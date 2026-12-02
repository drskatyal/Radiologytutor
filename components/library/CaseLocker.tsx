"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { ClipboardCheck, Eye, GraduationCap, LayoutGrid, List, Plus, Search } from "lucide-react";
import {
  Badge,
  Button,
  Card,
  EmptyState,
  IconButton,
  Input,
  PageContainer,
  Select,
  cn,
} from "@/components/ui";
import { caseTeachHref, caseViewHref } from "@/lib/caseShare";
import type { CaseStatus, Difficulty } from "@/lib/types";
import { warmCaseIntent, type CaseWarmTarget } from "@/components/viewer/caseWarmIntent";
import { ShareLinkControls } from "./ShareLinkControls";

export interface LockerCase {
  caseId: string;
  title: string;
  modality: string;
  status: CaseStatus;
  updatedAt?: string;
  studyCount: number;
  hasPack: boolean;
  sharePath: string | null;
  specialty?: string;
  difficulty?: Difficulty;
  findingCount?: number;
  clinicalHistory?: string;
  warmTarget?: CaseWarmTarget | null;
}

const UPDATED_FORMAT = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  year: "numeric",
  timeZone: "UTC",
});

function formatUpdated(iso?: string): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return UPDATED_FORMAT.format(date);
}

type SortKey = "updated" | "title" | "difficulty";

const DIFFICULTY_RANK: Record<Difficulty, number> = {
  beginner: 1,
  intermediate: 2,
  advanced: 3,
};

function formatDifficulty(d: Difficulty): string {
  return d.charAt(0).toUpperCase() + d.slice(1);
}

export function CaseLocker({
  cases,
  canManageShare,
  addCaseHref,
  signedIn = false,
}: {
  cases: LockerCase[];
  canManageShare: boolean;
  addCaseHref?: string;
  signedIn?: boolean;
}) {
  const [query, setQuery] = useState("");
  const [modalityFilter, setModalityFilter] = useState<string>("all");
  const [specialtyFilter, setSpecialtyFilter] = useState<string>("all");
  const [difficultyFilter, setDifficultyFilter] = useState<string>("all");
  const [sortBy, setSortBy] = useState<SortKey>("updated");
  const [layout, setLayout] = useState<"grid" | "list">("grid");

  const modalities = useMemo(() => {
    const set = new Set<string>();
    for (const c of cases) {
      const m = c.modality?.trim();
      if (m) set.add(m);
    }
    return [...set].sort();
  }, [cases]);

  const specialties = useMemo(() => {
    const set = new Set<string>();
    for (const c of cases) {
      const s = c.specialty?.trim();
      if (s) set.add(s);
    }
    return [...set].sort();
  }, [cases]);

  const hasFilters =
    query.trim() !== "" ||
    modalityFilter !== "all" ||
    specialtyFilter !== "all" ||
    difficultyFilter !== "all";

  function clearFilters() {
    setQuery("");
    setModalityFilter("all");
    setSpecialtyFilter("all");
    setDifficultyFilter("all");
  }

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    const filtered = cases.filter((item) => {
      if (modalityFilter !== "all" && item.modality !== modalityFilter) return false;
      if (specialtyFilter !== "all" && item.specialty !== specialtyFilter) return false;
      if (difficultyFilter !== "all" && item.difficulty !== difficultyFilter) return false;
      if (!q) return true;
      return [
        item.title,
        item.modality,
        item.specialty ?? "",
        item.difficulty ?? "",
        item.clinicalHistory ?? "",
        item.caseId,
      ]
        .join(" ")
        .toLowerCase()
        .includes(q);
    });
    return [...filtered].sort((a, b) => {
      if (sortBy === "title") return a.title.localeCompare(b.title);
      if (sortBy === "difficulty") {
        const ra = a.difficulty ? DIFFICULTY_RANK[a.difficulty] : 99;
        const rb = b.difficulty ? DIFFICULTY_RANK[b.difficulty] : 99;
        return ra - rb || a.title.localeCompare(b.title);
      }
      return (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "");
    });
  }, [cases, query, modalityFilter, specialtyFilter, difficultyFilter, sortBy]);

  if (cases.length === 0) {
    return (
      <PageContainer>
        <EmptyState
          icon={<Search aria-hidden="true" />}
          title={canManageShare ? "The locker is empty" : "No cases in the library yet"}
          description={
            canManageShare
              ? "Upload a study in Studio. It shows up here for viewing and sharing before anyone teaches it."
              : "Published studies will show up here. A teacher can also send you a share link."
          }
          action={
            addCaseHref ? (
              <Link href={addCaseHref}>
                <Button leadingIcon={<Plus className="h-4 w-4" aria-hidden="true" />}>Add a case</Button>
              </Link>
            ) : undefined
          }
        />
      </PageContainer>
    );
  }

  return (
    <PageContainer className="flex flex-col gap-5">
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <div className="min-w-[16rem] flex-1">
            <Input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search title, modality, clinical stem, or specialty"
              aria-label="Search cases"
              type="search"
            />
          </div>
          {specialties.length > 0 && (
            <div className="min-w-[10.5rem]">
              <Select
                aria-label="Filter by specialty"
                value={specialtyFilter}
                onChange={(e) => setSpecialtyFilter(e.target.value)}
              >
                <option value="all">All specialties</option>
                {specialties.map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </Select>
            </div>
          )}
          <div className="min-w-[9.5rem]">
            <Select
              aria-label="Filter by difficulty"
              value={difficultyFilter}
              onChange={(e) => setDifficultyFilter(e.target.value)}
            >
              <option value="all">All levels</option>
              <option value="beginner">Beginner</option>
              <option value="intermediate">Intermediate</option>
              <option value="advanced">Advanced</option>
            </Select>
          </div>
          <div className="min-w-[10.5rem]">
            <Select
              aria-label="Sort cases"
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value as SortKey)}
            >
              <option value="updated">Recently updated</option>
              <option value="title">Title A–Z</option>
              <option value="difficulty">Difficulty</option>
            </Select>
          </div>
          <div className="flex items-center gap-1" role="group" aria-label="Library layout">
            <IconButton
              type="button"
              aria-label="Grid layout"
              aria-pressed={layout === "grid"}
              size="md"
              variant={layout === "grid" ? "primary" : "secondary"}
              onClick={() => setLayout("grid")}
            >
              <LayoutGrid className="h-4 w-4" />
            </IconButton>
            <IconButton
              type="button"
              aria-label="List layout"
              aria-pressed={layout === "list"}
              size="md"
              variant={layout === "list" ? "primary" : "secondary"}
              onClick={() => setLayout("list")}
            >
              <List className="h-4 w-4" />
            </IconButton>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Filter by modality">
            {(["all", ...modalities] as const).map((m) => (
              <button
                key={m}
                type="button"
                aria-pressed={modalityFilter === m}
                onClick={() => setModalityFilter(m)}
                className={cn(
                  "rounded-full border px-3 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60",
                  modalityFilter === m
                    ? "border-accent bg-accent text-accent-foreground"
                    : "border-subtle bg-surface text-secondary hover:border-strong hover:text-primary"
                )}
              >
                {m === "all" ? "All modalities" : m}
              </button>
            ))}
          </div>
          <div className="flex items-center gap-2">
            <span className="text-xs tabular-nums text-muted">
              Showing {visible.length} of {cases.length} {cases.length === 1 ? "case" : "cases"}
            </span>
            {hasFilters && (
              <Button size="sm" variant="ghost" onClick={clearFilters}>
                Clear filters
              </Button>
            )}
          </div>
        </div>
      </div>

      {visible.length === 0 ? (
        <EmptyState
          title="No cases match"
          description="Try clearing one of the active filters or searching another term."
          action={
            <Button variant="secondary" onClick={clearFilters}>
              Clear filters
            </Button>
          }
        />
      ) : layout === "grid" ? (
        <ul className="grid list-none gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {visible.map((item) => (
            <li key={item.caseId}>
              <CaseCard item={item} canManageShare={canManageShare} signedIn={signedIn} />
            </li>
          ))}
        </ul>
      ) : (
        <ul className="flex list-none flex-col gap-3">
          {visible.map((item) => (
            <li key={item.caseId}>
              <CaseRow item={item} canManageShare={canManageShare} signedIn={signedIn} />
            </li>
          ))}
        </ul>
      )}
    </PageContainer>
  );
}

function Meta({ item }: { item: LockerCase }) {
  const when = formatUpdated(item.updatedAt);
  const findings = item.findingCount ?? 0;
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <Badge variant="neutral">{item.modality || "Study"}</Badge>
      {item.specialty ? <Badge variant="neutral">{item.specialty}</Badge> : null}
      {item.difficulty ? (
        <Badge variant="neutral">{formatDifficulty(item.difficulty)}</Badge>
      ) : null}
      <Badge variant={item.status === "published" ? "success" : "warning"}>{item.status}</Badge>
      <Badge variant="neutral" className="tabular-nums">
        {item.studyCount} {item.studyCount === 1 ? "study" : "studies"}
      </Badge>
      {findings > 0 ? (
        <Badge variant="neutral" className="tabular-nums">
          {findings} {findings === 1 ? "finding" : "findings"}
        </Badge>
      ) : null}
      {item.hasPack ? <Badge variant="accent">Teach pack</Badge> : null}
      {when ? <span className="text-xs text-muted tabular-nums">{when}</span> : null}
    </div>
  );
}

function Actions({
  item,
  canManageShare,
  onWarm,
}: {
  item: LockerCase;
  canManageShare: boolean;
  onWarm: () => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {item.hasPack ? (
        <>
          <Link href={caseTeachHref(item.caseId)} onPointerEnter={onWarm} onFocus={onWarm}>
            <Button
              size="sm"
              leadingIcon={<GraduationCap className="h-3.5 w-3.5" aria-hidden="true" />}
            >
              Teach
            </Button>
          </Link>
          <Link
            href={`/case/${encodeURIComponent(item.caseId)}?mode=exam`}
            onPointerEnter={onWarm}
            onFocus={onWarm}
          >
            <Button
              size="sm"
              variant="secondary"
              leadingIcon={<ClipboardCheck className="h-3.5 w-3.5" aria-hidden="true" />}
            >
              Blind Exam
            </Button>
          </Link>
        </>
      ) : null}
      <Link href={caseViewHref(item.caseId)} onPointerEnter={onWarm} onFocus={onWarm}>
        <Button
          size="sm"
          variant={item.hasPack ? "ghost" : "primary"}
          leadingIcon={<Eye className="h-3.5 w-3.5" aria-hidden="true" />}
        >
          View
        </Button>
      </Link>
      {canManageShare ? (
        <ShareLinkControls caseId={item.caseId} initialPath={item.sharePath} />
      ) : null}
    </div>
  );
}

function CaseCard({
  item,
  canManageShare,
  signedIn,
}: {
  item: LockerCase;
  canManageShare: boolean;
  signedIn: boolean;
}) {
  const onWarm = () => warmCaseIntent(signedIn ? item.warmTarget : null);
  return (
    <Card className="flex h-full flex-col gap-3" onPointerEnter={onWarm}>
      <div className="min-w-0">
        <h2 className="truncate text-sm font-semibold text-primary">{item.title}</h2>
        <p className="mt-1 truncate font-mono text-xs text-muted">{item.caseId}</p>
      </div>
      {item.clinicalHistory?.trim() ? (
        <p className="line-clamp-2 text-xs leading-relaxed text-secondary">
          {item.clinicalHistory.trim()}
        </p>
      ) : null}
      <Meta item={item} />
      <div className="mt-auto pt-1">
        <Actions item={item} canManageShare={canManageShare} onWarm={onWarm} />
      </div>
    </Card>
  );
}

function CaseRow({
  item,
  canManageShare,
  signedIn,
}: {
  item: LockerCase;
  canManageShare: boolean;
  signedIn: boolean;
}) {
  const onWarm = () => warmCaseIntent(signedIn ? item.warmTarget : null);
  return (
    <Card
      className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between"
      onPointerEnter={onWarm}
    >
      <div className="min-w-0 flex-1">
        <h2 className="truncate text-sm font-semibold text-primary">{item.title}</h2>
        {item.clinicalHistory?.trim() ? (
          <p className="mt-1 line-clamp-1 text-xs text-secondary">{item.clinicalHistory.trim()}</p>
        ) : null}
        <div className="mt-2">
          <Meta item={item} />
        </div>
      </div>
      <Actions item={item} canManageShare={canManageShare} onWarm={onWarm} />
    </Card>
  );
}
