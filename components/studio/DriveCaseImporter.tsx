"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import {
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Crosshair,
  Database,
  Download,
  FileText,
  HardDrive,
  Search,
  ShieldCheck,
} from "lucide-react";
import {
  Badge,
  Button,
  Card,
  EmptyState,
  Input,
  PageContainer,
  Select,
  Skeleton,
  useToast,
} from "@/components/ui";
import { StudioHeader } from "./StudioHeader";
import { difficultyBadgeVariant, difficultyLabel } from "@/lib/taxonomy";
import type { BodySystem, Difficulty } from "@/lib/types";

interface DriveCaseItem {
  id: string;
  diagnosis: string;
  modality: "CT" | "MR" | "CR";
  difficulty: Difficulty;
  system: BodySystem;
  subspecialty: string;
  collection: string;
  collectionLabel: string;
  pathologyCategory: string;
  age: string;
  sex: string;
  dicomFileCount: number;
  hasFullReport: boolean;
  clinicalHistory: string;
  impression: string;
  rawReportPreview: string;
  imported: boolean;
  pinnedFindings: number;
}

interface DriveCatalogResponse {
  available: boolean;
  archiveConfigured: boolean;
  totalInDrive?: number;
  total: number;
  importedTotal?: number;
  page: number;
  pageSize: number;
  items: DriveCaseItem[];
  hint?: string;
  facets: {
    modalities: Record<string, number>;
    difficulties: Record<string, number>;
    collections: string[];
  };
}

const SYSTEMS: BodySystem[] = [
  "Neuro",
  "Chest",
  "Abdominal",
  "MSK",
  "GU",
  "Head & Neck",
  "Cardiac",
  "Vascular",
];

function modLabel(mod: string): string {
  if (mod === "MR") return "MRI";
  if (mod === "CR" || mod === "DX") return "X-Ray";
  return mod;
}

export function DriveCaseImporter() {
  const { toast } = useToast();
  const [data, setData] = useState<DriveCatalogResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [query, setQuery] = useState("");
  const [modality, setModality] = useState("");
  const [difficulty, setDifficulty] = useState("");
  const [system, setSystem] = useState("");
  const [collection, setCollection] = useState("");
  const [page, setPage] = useState(1);

  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [importingIds, setImportingIds] = useState<Set<string>>(() => new Set());

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams();
      if (query.trim()) params.set("q", query.trim());
      if (modality) params.set("modality", modality);
      if (difficulty) params.set("difficulty", difficulty);
      if (system) params.set("system", system);
      if (collection) params.set("collection", collection);
      params.set("page", String(page));
      params.set("pageSize", "24");

      const res = await fetch(`/api/studio/drive-cases?${params.toString()}`, {
        cache: "no-store",
      });
      if (!res.ok) throw new Error(`Failed to load Drive catalog (${res.status})`);
      const json = (await res.json()) as DriveCatalogResponse;
      setData(json);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load Drive catalog.");
    } finally {
      setLoading(false);
    }
  }, [query, modality, difficulty, system, collection, page]);

  useEffect(() => {
    const id = window.setTimeout(() => void load(), 150);
    return () => window.clearTimeout(id);
  }, [load]);

  const runImport = useCallback(
    async (ids: string[]) => {
      if (ids.length === 0) return;
      setImportingIds((prev) => new Set([...prev, ...ids]));
      try {
        const res = await fetch("/api/studio/drive-cases/import", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            caseIds: ids,
            maxSlicesPerSeries: 40,
            maxSeriesPerStudy: 1,
            organize: true,
          }),
        });
        const json = (await res.json().catch(() => ({}))) as {
          imported?: Array<{ caseId: string; title: string; parsedFindingsCount: number }>;
          failed?: Array<{ id: string; error: string }>;
          error?: string;
        };
        if (!res.ok) throw new Error(json.error || `Import failed (${res.status})`);

        const okCount = json.imported?.length ?? 0;
        const failCount = json.failed?.length ?? 0;
        if (okCount > 0) {
          toast({
            variant: "success",
            title: `${okCount} case${okCount === 1 ? "" : "s"} de-identified & imported`,
            description:
              okCount === 1 && json.imported?.[0]
                ? `${json.imported[0].parsedFindingsCount} report findings ready to pin in Studio.`
                : "Courses, difficulty tracks, and practice tests were updated automatically.",
          });
        }
        if (failCount > 0) {
          toast({
            variant: "warning",
            title: `${failCount} case${failCount === 1 ? "" : "s"} skipped`,
            description: json.failed?.[0]?.error,
          });
        }
        setSelected((prev) => {
          const next = new Set(prev);
          for (const id of ids) next.delete(id);
          return next;
        });
        await load();
      } catch (err) {
        toast({
          variant: "danger",
          title: "Import failed",
          description: err instanceof Error ? err.message : undefined,
        });
      } finally {
        setImportingIds((prev) => {
          const next = new Set(prev);
          for (const id of ids) next.delete(id);
          return next;
        });
      }
    },
    [load, toast]
  );

  const toggleSelected = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else if (next.size < 12) next.add(id);
      return next;
    });
  };

  return (
    <div>
      <StudioHeader active="import" />
      <PageContainer className="space-y-5">
        {/* PHI & Non-Diagnostic Guard Banner */}
        <div className="flex flex-wrap items-center justify-between gap-4 rounded-2xl border border-subtle bg-surface p-4 shadow-sm">
          <div className="flex items-start gap-3">
            <span className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-accent-muted text-accent">
              <ShieldCheck className="h-5 w-5" aria-hidden="true" />
            </span>
            <div>
              <h2 className="text-sm font-semibold text-primary">
                Automatic PHI Scrubbing + Scanned-Sheet Removal (CT, MRI & X-Ray · No Ultrasound)
              </h2>
              <p className="mt-0.5 text-xs leading-relaxed text-secondary">
                Every import strips patient names, IDs, DOBs, accessions, and physicians from both DICOM headers and reports, and automatically drops scanned requisitions, handwritten tech notes, dose reports, color screen captures, and ultrasound.
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant={data?.archiveConfigured ? "success" : "warning"}>
              <Database className="mr-1 h-3 w-3" aria-hidden="true" />
              {data?.archiveConfigured ? "DICOM Archive Connected" : "DICOM Archive Offline"}
            </Badge>
            {data?.totalInDrive != null && (
              <Badge variant="neutral" className="font-mono tabular-nums">
                {data.importedTotal ?? 0} / {data.totalInDrive.toLocaleString()} imported
              </Badge>
            )}
          </div>
        </div>

        {/* Filter bar */}
        <Card className="space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            {(
              [
                { value: "", label: "All modalities", count: data?.totalInDrive },
                { value: "CT", label: "CT", count: data?.facets.modalities.CT },
                { value: "MR", label: "MRI", count: data?.facets.modalities.MR },
                { value: "CR", label: "X-Ray", count: data?.facets.modalities.CR },
              ] as const
            ).map((opt) => (
              <button
                key={opt.label}
                type="button"
                onClick={() => {
                  setModality(opt.value);
                  setPage(1);
                }}
                className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-semibold transition-colors ${
                  modality === opt.value
                    ? "border-accent bg-accent text-accent-foreground"
                    : "border-subtle bg-elevated text-secondary hover:border-strong hover:text-primary"
                }`}
              >
                {opt.label}
                {opt.count != null && (
                  <span className="font-mono text-[11px] opacity-80 tabular-nums">
                    {opt.count.toLocaleString()}
                  </span>
                )}
              </button>
            ))}

            <span className="hidden h-5 w-px bg-subtle sm:inline-block" aria-hidden="true" />

            {(
              [
                { value: "", label: "Any difficulty" },
                { value: "beginner", label: "Beginner" },
                { value: "intermediate", label: "Intermediate" },
                { value: "advanced", label: "Advanced" },
              ] as const
            ).map((opt) => (
              <button
                key={opt.label}
                type="button"
                onClick={() => {
                  setDifficulty(opt.value);
                  setPage(1);
                }}
                className={`rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors ${
                  difficulty === opt.value
                    ? "border-accent bg-accent-muted text-accent"
                    : "border-subtle bg-surface text-secondary hover:border-strong hover:text-primary"
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>

          <div className="grid gap-2.5 sm:grid-cols-12">
            <div className="relative sm:col-span-5">
              <Search
                className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted"
                aria-hidden="true"
              />
              <Input
                type="search"
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setPage(1);
                }}
                placeholder="Search diagnosis, finding, or clinical stem…"
                className="pl-9"
                aria-label="Search Drive cases"
              />
            </div>
            <div className="sm:col-span-3">
              <Select
                aria-label="Filter by body system"
                value={system}
                onChange={(e) => {
                  setSystem(e.target.value);
                  setPage(1);
                }}
              >
                <option value="">All systems</option>
                {SYSTEMS.map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </Select>
            </div>
            <div className="sm:col-span-4">
              <Select
                aria-label="Filter by Drive collection"
                value={collection}
                onChange={(e) => {
                  setCollection(e.target.value);
                  setPage(1);
                }}
              >
                <option value="">All collections (no US)</option>
                {(data?.facets.collections ?? []).map((col) => (
                  <option key={col} value={col}>
                    {col}
                  </option>
                ))}
              </Select>
            </div>
          </div>

          {selected.size > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-accent/30 bg-accent-muted/40 px-3.5 py-2.5">
              <span className="text-xs font-semibold text-primary tabular-nums">
                {selected.size} case{selected.size === 1 ? "" : "s"} selected (max 12 per batch)
              </span>
              <div className="flex items-center gap-2">
                <Button size="sm" variant="ghost" onClick={() => setSelected(new Set())}>
                  Clear
                </Button>
                <Button
                  size="sm"
                  leadingIcon={<Download className="h-3.5 w-3.5" aria-hidden="true" />}
                  onClick={() => void runImport(Array.from(selected))}
                  loading={importingIds.size > 0}
                  disabled={!data?.archiveConfigured}
                >
                  De-identify & Import {selected.size}
                </Button>
              </div>
            </div>
          )}
        </Card>

        {/* Results list */}
        {loading && !data ? (
          <div className="space-y-3">
            {Array.from({ length: 5 }).map((_, i) => (
              <Skeleton key={i} className="h-24 w-full rounded-xl" />
            ))}
          </div>
        ) : error ? (
          <EmptyState
            icon={<HardDrive aria-hidden="true" />}
            title="Could not load Drive catalog"
            description={error}
            action={
              <Button variant="secondary" onClick={() => void load()}>
                Retry
              </Button>
            }
          />
        ) : !data?.available ? (
          <EmptyState
            icon={<HardDrive aria-hidden="true" />}
            title="Drive catalog not indexed yet"
            description={
              data?.hint ??
              "Run `npm run drive:index` to scan G:\\My Drive\\OnePacs_MRI_Teaching_Platform and match full radiology reports."
            }
          />
        ) : data.items.length === 0 ? (
          <EmptyState
            icon={<Search aria-hidden="true" />}
            title="No Drive cases match these filters"
            description="Try broadening your search, modality, or collection filter."
            action={
              <Button
                variant="secondary"
                onClick={() => {
                  setQuery("");
                  setModality("");
                  setDifficulty("");
                  setSystem("");
                  setCollection("");
                  setPage(1);
                }}
              >
                Reset filters
              </Button>
            }
          />
        ) : (
          <div className="space-y-2.5">
            <div className="flex items-center justify-between text-xs text-muted">
              <span className="tabular-nums">
                Showing {(page - 1) * data.pageSize + 1}–
                {Math.min(page * data.pageSize, data.total)} of {data.total.toLocaleString()} cases
              </span>
              <div className="flex items-center gap-2">
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={page <= 1}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                >
                  Previous
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={page * data.pageSize >= data.total}
                  onClick={() => setPage((p) => p + 1)}
                >
                  Next
                </Button>
              </div>
            </div>

            {data.items.map((item) => {
              const isSelected = selected.has(item.id);
              const isBusy = importingIds.has(item.id);
              const isExpanded = expandedId === item.id;
              return (
                <Card
                  key={item.id}
                  padded={false}
                  className={`overflow-hidden transition-colors ${
                    isSelected ? "border-accent ring-1 ring-accent/30" : ""
                  }`}
                >
                  <div className="flex flex-wrap items-start gap-3 p-4">
                    <input
                      type="checkbox"
                      checked={isSelected}
                      onChange={() => toggleSelected(item.id)}
                      aria-label={`Select ${item.diagnosis}`}
                      className="mt-1 h-4 w-4 rounded border-strong text-accent focus:ring-accent"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge variant="neutral" className="font-mono">
                          {modLabel(item.modality)}
                        </Badge>
                        <Badge variant={difficultyBadgeVariant(item.difficulty)}>
                          {difficultyLabel(item.difficulty)}
                        </Badge>
                        <Badge variant="info">{item.system}</Badge>
                        <Badge variant="neutral">{item.collectionLabel}</Badge>
                        {item.imported && (
                          <Badge variant="success">
                            <CheckCircle2 className="mr-1 h-3 w-3" aria-hidden="true" />
                            Imported{item.pinnedFindings > 0 ? ` · ${item.pinnedFindings} pinned` : ""}
                          </Badge>
                        )}
                      </div>

                      <h3 className="mt-1.5 text-sm font-semibold text-primary">
                        {item.diagnosis}
                      </h3>
                      {item.impression && (
                        <p className="mt-1 line-clamp-2 text-xs leading-relaxed text-secondary">
                          {item.impression}
                        </p>
                      )}
                      <div className="mt-2 flex flex-wrap items-center gap-3 text-[11px] text-muted tabular-nums">
                        <span>{item.dicomFileCount || "Multi"} DICOM files</span>
                        <span>·</span>
                        <span>{item.hasFullReport ? "Full de-identified report matched" : "Impression matched"}</span>
                        {item.age && (
                          <>
                            <span>·</span>
                            <span>
                              {item.age}
                              {item.sex ? ` ${item.sex}` : ""}
                            </span>
                          </>
                        )}
                      </div>
                    </div>

                    <div className="flex shrink-0 flex-wrap items-center gap-2">
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => setExpandedId(isExpanded ? null : item.id)}
                        leadingIcon={<FileText className="h-3.5 w-3.5" aria-hidden="true" />}
                        trailingIcon={
                          isExpanded ? (
                            <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
                          ) : (
                            <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                          )
                        }
                      >
                        Report
                      </Button>

                      {item.imported ? (
                        <Link href={`/studio/cases/${encodeURIComponent(item.id)}/record`}>
                          <Button
                            size="sm"
                            leadingIcon={<Crosshair className="h-3.5 w-3.5" aria-hidden="true" />}
                          >
                            Pin findings
                          </Button>
                        </Link>
                      ) : (
                        <Button
                          size="sm"
                          variant="secondary"
                          leadingIcon={<Download className="h-3.5 w-3.5" aria-hidden="true" />}
                          onClick={() => void runImport([item.id])}
                          loading={isBusy}
                          disabled={!data.archiveConfigured}
                        >
                          Import
                        </Button>
                      )}
                    </div>
                  </div>

                  {isExpanded && (
                    <div className="border-t border-subtle bg-canvas/60 px-4 py-3">
                      <p className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-muted">
                        De-identified source report preview
                      </p>
                      <pre className="max-h-60 overflow-y-auto whitespace-pre-wrap rounded-lg border border-subtle bg-surface p-3 font-sans text-xs leading-relaxed text-secondary">
                        {item.rawReportPreview || item.impression || "No report text available."}
                      </pre>
                    </div>
                  )}
                </Card>
              );
            })}
          </div>
        )}
      </PageContainer>
    </div>
  );
}
