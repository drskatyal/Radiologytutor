"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import {
  ArrowRight,
  Award,
  BookOpen,
  ClipboardCheck,
  Clock,
  ExternalLink,
  Layers,
  ShieldAlert,
  Sparkles,
  Stethoscope,
} from "lucide-react";
import { Badge, Button, Card, EmptyState, PageContainer } from "@/components/ui";
import { FilmPlane } from "@/components/brand/FilmPlane";
import { difficultyBadgeVariant, difficultyLabel, SYSTEM_CAPTION } from "@/lib/taxonomy";
import type { BodySystem, Difficulty } from "@/lib/types";

export interface PracticeCourseRow {
  id: string;
  title: string;
  description: string;
  system?: BodySystem;
  difficulty?: Difficulty;
  specialty?: string;
  caseCount: number;
  assessmentId?: string;
  questionCount: number;
  passingScore?: number;
  bestScore?: number | null;
  passed?: boolean;
}

export interface PracticeCaseRow {
  caseId: string;
  title: string;
  modality: string;
  system?: BodySystem;
  difficulty?: Difficulty;
  specialty?: string;
  findingCount: number;
  tags?: string[];
  examReady: boolean;
}

function modLabel(mod: string): string {
  if (mod === "MR") return "MRI";
  if (mod === "CR" || mod === "DX") return "X-Ray";
  return mod;
}

export function PracticeHub({
  courses,
  cases,
  isSignedIn,
}: {
  courses: PracticeCourseRow[];
  cases: PracticeCaseRow[];
  isSignedIn: boolean;
}) {
  const [modality, setModality] = useState<string>("");
  const [difficulty, setDifficulty] = useState<string>("");
  const [system, setSystem] = useState<string>("");

  const counts = useMemo(() => {
    const byMod = { CT: 0, MR: 0, CR: 0 };
    const byDiff = { beginner: 0, intermediate: 0, advanced: 0 };
    const bySys = new Map<BodySystem, number>();
    for (const c of cases) {
      if (c.modality === "CT") byMod.CT += 1;
      else if (c.modality === "MR") byMod.MR += 1;
      else if (c.modality === "CR" || c.modality === "DX") byMod.CR += 1;
      if (c.difficulty && c.difficulty in byDiff) byDiff[c.difficulty] += 1;
      if (c.system) bySys.set(c.system, (bySys.get(c.system) ?? 0) + 1);
    }
    return { byMod, byDiff, bySys };
  }, [cases]);

  const filteredCourses = useMemo(
    () =>
      courses.filter((c) => {
        if (difficulty && c.difficulty !== difficulty) return false;
        if (system && c.system !== system) return false;
        if (modality) {
          const titleUpper = c.title.toUpperCase();
          if (modality === "CT" && !titleUpper.includes("CT")) return false;
          if (modality === "MR" && !titleUpper.includes("MRI")) return false;
          if (modality === "CR" && !titleUpper.includes("X-RAY")) return false;
        }
        return true;
      }),
    [courses, difficulty, system, modality]
  );

  const filteredCases = useMemo(
    () =>
      cases.filter((c) => {
        if (modality) {
          if (modality === "CR" && c.modality !== "CR" && c.modality !== "DX") return false;
          if (modality !== "CR" && c.modality !== modality) return false;
        }
        if (difficulty && c.difficulty !== difficulty) return false;
        if (system && c.system !== system) return false;
        return true;
      }),
    [cases, modality, difficulty, system]
  );

  const systems = Array.from(counts.bySys.entries()).sort((a, b) => b[1] - a[1]);

  return (
    <PageContainer className="space-y-8">
      {/* 1. Modality & Difficulty Quick Track Matrix */}
      <section className="grid gap-4 lg:grid-cols-12">
        <Card className="space-y-3 lg:col-span-6">
          <div className="flex items-center justify-between">
            <h2 className="text-xs font-semibold uppercase tracking-wide text-muted">
              Browse by modality
            </h2>
            {modality && (
              <button
                type="button"
                onClick={() => setModality("")}
                className="text-xs font-medium text-accent hover:underline"
              >
                Reset
              </button>
            )}
          </div>
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
            {(
              [
                { id: "CT", label: "CT", desc: "Chest, Abdomen, Neuro", count: counts.byMod.CT },
                { id: "MR", label: "MRI", desc: "Brain, Spine, MSK, Body", count: counts.byMod.MR },
                { id: "CR", label: "X-Ray", desc: "Chest, Trauma, Lines", count: counts.byMod.CR },
              ] as const
            ).map((m) => {
              const active = modality === m.id;
              return (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => setModality(active ? "" : m.id)}
                  className={`flex flex-col rounded-xl border p-3 text-left transition-all ${
                    active
                      ? "border-accent bg-accent-muted/40 ring-1 ring-accent/30"
                      : "border-subtle bg-surface hover:border-strong"
                  }`}
                >
                  <div className="flex items-center justify-between">
                    <span className="font-mono text-sm font-bold text-primary">{m.label}</span>
                    <Badge variant={active ? "accent" : "neutral"} className="font-mono tabular-nums">
                      {m.count}
                    </Badge>
                  </div>
                  <span className="mt-1.5 text-[11px] leading-snug text-muted">{m.desc}</span>
                </button>
              );
            })}
          </div>
        </Card>

        <Card className="space-y-3 lg:col-span-6">
          <div className="flex items-center justify-between">
            <h2 className="text-xs font-semibold uppercase tracking-wide text-muted">
              Browse by difficulty
            </h2>
            {difficulty && (
              <button
                type="button"
                onClick={() => setDifficulty("")}
                className="text-xs font-medium text-accent hover:underline"
              >
                Reset
              </button>
            )}
          </div>
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
            {(
              [
                { id: "beginner", label: "Beginner", desc: "Classic search patterns", count: counts.byDiff.beginner },
                { id: "intermediate", label: "Intermediate", desc: "Core rotation & call", count: counts.byDiff.intermediate },
                { id: "advanced", label: "Advanced", desc: "Board & Rare 25 viva", count: counts.byDiff.advanced },
              ] as const
            ).map((d) => {
              const active = difficulty === d.id;
              return (
                <button
                  key={d.id}
                  type="button"
                  onClick={() => setDifficulty(active ? "" : d.id)}
                  className={`flex flex-col rounded-xl border p-3 text-left transition-all ${
                    active
                      ? "border-accent bg-accent-muted/40 ring-1 ring-accent/30"
                      : "border-subtle bg-surface hover:border-strong"
                  }`}
                >
                  <div className="flex items-center justify-between gap-1">
                    <Badge variant={difficultyBadgeVariant(d.id)}>{d.label}</Badge>
                    <span className="font-mono text-xs font-semibold text-secondary tabular-nums">
                      {d.count}
                    </span>
                  </div>
                  <span className="mt-2 text-[11px] leading-snug text-muted">{d.desc}</span>
                </button>
              );
            })}
          </div>
        </Card>
      </section>

      {/* 2. Body System Quick Chips */}
      {systems.length > 0 && (
        <section className="space-y-2.5">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-primary">Body systems</h2>
            {system && (
              <button
                type="button"
                onClick={() => setSystem("")}
                className="text-xs font-medium text-accent hover:underline"
              >
                Show all systems
              </button>
            )}
          </div>
          <div className="flex flex-wrap gap-2">
            {systems.map(([sys, count]) => {
              const active = system === sys;
              return (
                <button
                  key={sys}
                  type="button"
                  onClick={() => setSystem(active ? "" : sys)}
                  title={SYSTEM_CAPTION[sys]}
                  className={`inline-flex items-center gap-2 rounded-full border px-3.5 py-1.5 text-xs font-medium transition-colors ${
                    active
                      ? "border-accent bg-accent text-accent-foreground"
                      : "border-subtle bg-surface text-secondary hover:border-strong hover:text-primary"
                  }`}
                >
                  {sys}
                  <span className="font-mono text-[11px] opacity-80 tabular-nums">{count}</span>
                </button>
              );
            })}
          </div>
        </section>
      )}

      {/* 3. Timed Practice Tests & Track Courses */}
      <section className="space-y-4">
        <div className="flex flex-wrap items-end justify-between gap-2">
          <div>
            <h2 className="flex items-center gap-2 text-lg font-semibold tracking-tight text-primary">
              <ClipboardCheck className="h-5 w-5 text-accent" aria-hidden="true" />
              Practice Tests & Curated Tracks
            </h2>
            <p className="mt-0.5 text-sm text-secondary">
              Diagnosis MCQs, concise report-writing rubrics, and spatial click-to-locate drills organized by modality, system, and difficulty.
            </p>
          </div>
          <Badge variant="neutral" className="font-mono tabular-nums">
            {filteredCourses.length} track{filteredCourses.length === 1 ? "" : "s"}
          </Badge>
        </div>

        {filteredCourses.length === 0 ? (
          <EmptyState
            icon={<BookOpen aria-hidden="true" />}
            title="No practice tracks match these filters"
            description="Clear one of the modality, difficulty, or system filters to view all tracks."
            action={
              <Button
                variant="secondary"
                onClick={() => {
                  setModality("");
                  setDifficulty("");
                  setSystem("");
                }}
              >
                Reset filters
              </Button>
            }
          />
        ) : (
          <div className="grid gap-4 md:grid-cols-2">
            {filteredCourses.map((course) => (
              <Card
                key={course.id}
                className="flex flex-col justify-between gap-4 transition-[border-color,box-shadow] duration-150 hover:border-strong hover:shadow-md"
              >
                <div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {course.difficulty && (
                      <Badge variant={difficultyBadgeVariant(course.difficulty)}>
                        {difficultyLabel(course.difficulty)}
                      </Badge>
                    )}
                    {course.system && <Badge variant="info">{course.system}</Badge>}
                    {course.specialty && <Badge variant="neutral">{course.specialty}</Badge>}
                    {course.bestScore != null && (
                      <Badge variant={course.passed ? "success" : "warning"} className="tabular-nums">
                        <Award className="mr-1 h-3 w-3" aria-hidden="true" />
                        Best {course.bestScore}%
                      </Badge>
                    )}
                  </div>
                  <h3 className="mt-2.5 text-base font-semibold tracking-tight text-primary">
                    {course.title}
                  </h3>
                  <p className="mt-1 text-xs leading-relaxed text-secondary">
                    {course.description}
                  </p>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-subtle pt-3">
                  <div className="flex items-center gap-3 font-mono text-[11px] text-muted tabular-nums">
                    <span className="inline-flex items-center gap-1">
                      <Layers className="h-3.5 w-3.5" aria-hidden="true" />
                      {course.caseCount} case{course.caseCount === 1 ? "" : "s"}
                    </span>
                    {course.questionCount > 0 && (
                      <span className="inline-flex items-center gap-1">
                        <Clock className="h-3.5 w-3.5" aria-hidden="true" />
                        {course.questionCount} Qs · Pass ≥ {course.passingScore ?? 70}%
                      </span>
                    )}
                  </div>
                  <Link href={`/course/${encodeURIComponent(course.id)}`}>
                    <Button
                      size="sm"
                      trailingIcon={<ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />}
                    >
                      {course.questionCount > 0 ? "Start practice test" : "Open track"}
                    </Button>
                  </Link>
                </div>
              </Card>
            ))}
          </div>
        )}
      </section>

      {/* 4. Blind Exam & Viva Mode Simulator */}
      <section className="space-y-4">
        <div className="flex flex-wrap items-end justify-between gap-2">
          <div>
            <h2 className="flex items-center gap-2 text-lg font-semibold tracking-tight text-primary">
              <ShieldAlert className="h-5 w-5 text-accent" aria-hidden="true" />
              Blind Exam & Viva Simulator
            </h2>
            <p className="mt-0.5 text-sm text-secondary">
              Read the real DICOM stack blind with a countdown timer, dictate or type your report, click the lesion, and reveal the attending&apos;s verified pins only after submission.
            </p>
          </div>
          {!isSignedIn && (
            <Link href="/sign-in?next=/practice">
              <Button size="sm" variant="secondary">
                Sign in to save exam scores
              </Button>
            </Link>
          )}
        </div>

        {filteredCases.length === 0 ? (
          <EmptyState
            icon={<Stethoscope aria-hidden="true" />}
            title="No cases match these filters"
            description="Reset filters or import more cases from Studio → Import from Drive."
          />
        ) : (
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {filteredCases.slice(0, 12).map((c) => (
              <Card key={c.caseId} padded={false} className="flex flex-col overflow-hidden">
                <div className="relative h-24 w-full border-b border-subtle bg-imaging">
                  <FilmPlane
                    modality={c.modality}
                    system={c.system}
                    className="h-full w-full rounded-none border-0"
                  >
                    <span className="pointer-events-none absolute right-2 top-2 rounded bg-black/75 px-1.5 py-0.5 font-mono text-[10px] text-white ring-1 ring-white/15">
                      {modLabel(c.modality)}
                    </span>
                  </FilmPlane>
                </div>
                <div className="flex flex-1 flex-col gap-2.5 p-3.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {c.difficulty && (
                      <Badge variant={difficultyBadgeVariant(c.difficulty)}>
                        {difficultyLabel(c.difficulty)}
                      </Badge>
                    )}
                    {c.system && <Badge variant="neutral">{c.system}</Badge>}
                  </div>
                  <h3 className="line-clamp-2 text-sm font-semibold text-primary">{c.title}</h3>
                  <div className="mt-auto flex items-center gap-2 border-t border-subtle pt-2.5">
                    <Link href={`/case/${encodeURIComponent(c.caseId)}`} className="flex-1">
                      <Button size="sm" variant="secondary" className="w-full">
                        Study
                      </Button>
                    </Link>
                    {c.examReady ? (
                      <Link
                        href={`/case/${encodeURIComponent(c.caseId)}?mode=exam`}
                        className="flex-1"
                      >
                        <Button size="sm" className="w-full">
                          Blind Exam
                        </Button>
                      </Link>
                    ) : (
                      <Link
                        href={`/studio/cases/${encodeURIComponent(c.caseId)}/record`}
                        className="flex-1"
                      >
                        <Button size="sm" variant="ghost" className="w-full">
                          Pin first
                        </Button>
                      </Link>
                    )}
                  </div>
                </div>
              </Card>
            ))}
          </div>
        )}
      </section>

      {/* 5. Cross-link to Separate Normal Anatomy Atlas Repository (anatomy.flowrad.ai) */}
      <section>
        <div className="flex flex-wrap items-center justify-between gap-4 rounded-2xl border border-black/15 bg-[#0B0C0E] p-6 text-white shadow-lg">
          <div className="max-w-2xl">
            <span className="inline-flex items-center gap-1.5 rounded-full border border-white/15 bg-white/[0.06] px-2.5 py-0.5 font-mono text-[11px] text-accent-bright">
              <Sparkles className="h-3 w-3" aria-hidden="true" />
              NORMAL ANATOMY REPOSITORY
            </span>
            <h2 className="mt-2.5 text-xl font-semibold tracking-tight text-white">
              Need a normal reference scan beside your pathology read?
            </h2>
            <p className="mt-1 text-sm leading-relaxed text-white/65">
              Normal anatomy lives in its own dedicated FlowRad Anatomy Atlas (CT, MRI, CTA, MRA &amp; X-Ray normal stacks with interactive structure overlays and leader lines).
            </p>
          </div>
          <a
            href="https://anatomy.flowrad.ai"
            target="_blank"
            rel="noopener noreferrer"
          >
            <Button
              size="lg"
              trailingIcon={<ExternalLink className="h-4 w-4" aria-hidden="true" />}
            >
              Open Normal Anatomy Atlas
            </Button>
          </a>
        </div>
      </section>
    </PageContainer>
  );
}
