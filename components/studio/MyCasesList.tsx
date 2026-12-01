"use client";

// Studio / My cases — the default Studio tab. A grid of the author's own
// cases (drafts + published) with the actions that matter at each stage:
// edit findings, continue recording (drafts), preview as a student, and
// publish/unpublish. Folds the old admin "Cases" list into the teaching home.

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { CircleAlert, Crosshair, Pencil, Play, Plus, Stethoscope, Trash2 } from "lucide-react";
import { FilmPlane } from "@/components/brand/FilmPlane";
import {
  Button,
  Card,
  EmptyState,
  IconButton,
  Input,
  Modal,
  PageContainer,
  Skeleton,
  Tabs,
  useToast,
} from "@/components/ui";
import { StudioHeader } from "./StudioHeader";
import { caseReadiness, CaseReadinessPills } from "./CaseReadiness";
import { deleteCase as apiDeleteCase, fetchCases, updateCase as apiUpdateCase } from "@/components/admin/api";
import type { AdminCaseRow, CaseStatus } from "@/components/admin/types";

type Filter = "all" | CaseStatus;

export function MyCasesList() {
  const { toast } = useToast();
  const [cases, setCases] = useState<AdminCaseRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>("all");
  const [query, setQuery] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<AdminCaseRow | null>(null);
  const [deleting, setDeleting] = useState(false);

  async function load() {
    setLoading(true);
    try {
      const cs = await fetchCases();
      setCases(cs);
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const counts = useMemo(
    () => ({
      all: cases.length,
      draft: cases.filter((c) => c.status === "draft").length,
      published: cases.filter((c) => c.status === "published").length,
    }),
    [cases]
  );

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return cases.filter((c) => {
      if (filter !== "all" && c.status !== filter) return false;
      if (!q) return true;
      return [c.title, c.modality, c.specialty ?? "", c.caseId]
        .join(" ")
        .toLowerCase()
        .includes(q);
    });
  }, [cases, filter, query]);

  async function togglePublish(c: AdminCaseRow) {
    const next: CaseStatus = c.status === "published" ? "draft" : "published";
    if (next === "published" && !caseReadiness(c).approved) return;
    setBusyId(c.caseId);
    setCases((prev) => prev.map((x) => (x.caseId === c.caseId ? { ...x, status: next } : x)));
    try {
      await apiUpdateCase(c.caseId, { status: next });
      toast({
        variant: "success",
        title: next === "published" ? "Case published" : "Case unpublished",
        description: next === "published" ? "Students can now see this case." : "This case is hidden from students.",
      });
    } catch (e) {
      setCases((prev) => prev.map((x) => (x.caseId === c.caseId ? { ...x, status: c.status } : x)));
      toast({ variant: "danger", title: "Could not update status", description: (e as Error).message });
    } finally {
      setBusyId(null);
    }
  }

  async function confirmDelete() {
    if (!pendingDelete) return;
    const target = pendingDelete;
    setDeleting(true);
    try {
      await apiDeleteCase(target.caseId);
      setCases((prev) => prev.filter((c) => c.caseId !== target.caseId));
      toast({ variant: "success", title: "Case deleted", description: `"${target.title}" removed.` });
      setPendingDelete(null);
    } catch (e) {
      toast({ variant: "danger", title: "Could not delete case", description: (e as Error).message });
    } finally {
      setDeleting(false);
    }
  }

  return (
    <div>
      <StudioHeader active="cases" />
      <PageContainer>
        {loading ? (
          <LoadingGrid />
        ) : error ? (
          <EmptyState
            icon={<CircleAlert aria-hidden="true" />}
            title="Couldn't load your cases"
            description={error}
            action={
              <Button variant="secondary" onClick={load}>
                Retry
              </Button>
            }
          />
        ) : cases.length === 0 ? (
          <EmptyState
            icon={<Stethoscope aria-hidden="true" />}
            title="No cases yet — teach your first study"
            description="Upload a DICOM study, mark the findings, and record your read."
            action={
              <Link href="/studio/new">
                <Button leadingIcon={<Plus className="h-4 w-4" aria-hidden="true" />}>Create a case</Button>
              </Link>
            }
          />
        ) : (
          <div className="flex flex-col gap-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <Tabs
                value={filter}
                onValueChange={(v) => setFilter(v as Filter)}
                items={[
                  { value: "all", label: "All", count: counts.all },
                  { value: "published", label: "Published", count: counts.published },
                  { value: "draft", label: "Drafts", count: counts.draft },
                ]}
              />
              <div className="flex min-w-[14rem] flex-1 items-center gap-2 sm:max-w-xs">
                <Input
                  type="search"
                  aria-label="Search my cases"
                  placeholder="Search title, modality, or ID"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
                {(filter !== "all" || query.trim() !== "") && (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      setFilter("all");
                      setQuery("");
                    }}
                  >
                    Clear
                  </Button>
                )}
              </div>
            </div>
            {visible.length === 0 ? (
              <EmptyState
                title={query.trim() ? "No matching cases" : `No ${filter} cases`}
                description="Try clearing your search or status filter."
                action={
                  <Button
                    variant="secondary"
                    onClick={() => {
                      setFilter("all");
                      setQuery("");
                    }}
                  >
                    Show all cases
                  </Button>
                }
              />
            ) : (
              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                {visible.map((c) => (
                  <CaseTile
                    key={c.caseId}
                    c={c}
                    busy={busyId === c.caseId}
                    onPublishToggle={() => togglePublish(c)}
                    onDelete={() => setPendingDelete(c)}
                  />
                ))}
              </div>
            )}
          </div>
        )}
      </PageContainer>

      <Modal
        open={pendingDelete != null}
        onClose={() => !deleting && setPendingDelete(null)}
        title="Delete case?"
        description={
          pendingDelete
            ? `"${pendingDelete.title}" and its findings will be permanently removed. The underlying study stays in the imaging archive.`
            : undefined
        }
        footer={
          <>
            <Button variant="ghost" onClick={() => setPendingDelete(null)} disabled={deleting}>
              Cancel
            </Button>
            <Button variant="danger" onClick={confirmDelete} loading={deleting}>
              Delete case
            </Button>
          </>
        }
      />
    </div>
  );
}

function CaseTile({
  c,
  busy,
  onPublishToggle,
  onDelete,
}: {
  c: AdminCaseRow;
  busy: boolean;
  onPublishToggle: () => void;
  onDelete: () => void;
}) {
  const readiness = caseReadiness(c);
  const canPublish = c.status === "published" || readiness.approved;
  return (
    <Card padded={false} className="group flex h-full flex-col overflow-hidden transition-[border-color,box-shadow] duration-150 ease-draw hover:border-strong hover:shadow-md">
      {/* Clinical scan plate header */}
      <Link
        href={
          c.status === "draft"
            ? `/studio/cases/${encodeURIComponent(c.caseId)}/record`
            : `/studio/cases/${encodeURIComponent(c.caseId)}`
        }
        className="relative block h-28 w-full overflow-hidden border-b border-subtle bg-imaging focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent"
      >
        <FilmPlane
          modality={c.modality}
          system={c.specialty}
          className="h-full w-full rounded-none border-0"
        >
          <span className="pointer-events-none absolute right-2 top-2 rounded-md bg-black/75 px-2 py-0.5 text-[11px] font-medium capitalize text-white ring-1 ring-white/15 backdrop-blur-sm">
            {c.status}
          </span>
          <span className="pointer-events-none absolute bottom-1.5 right-2 rounded bg-black/75 px-1.5 py-0.5 font-mono text-[10px] tabular-nums text-white/90 ring-1 ring-white/15">
            {c.findingCount} finding{c.findingCount === 1 ? "" : "s"}
          </span>
        </FilmPlane>
      </Link>

      <div className="flex flex-1 flex-col gap-3 p-4">
        <div className="min-w-0">
          <Link
            href={`/studio/cases/${encodeURIComponent(c.caseId)}`}
            className="block truncate text-sm font-semibold tracking-tight text-primary transition-colors duration-150 hover:text-accent"
          >
            {c.title}
          </Link>
          {c.specialty && (
            <p className="mt-0.5 truncate text-xs text-muted">{c.specialty}</p>
          )}
        </div>

        <CaseReadinessPills c={c} />

        <div className="mt-auto flex flex-wrap items-center gap-1.5 border-t border-subtle pt-3">
          <Link href={`/studio/cases/${encodeURIComponent(c.caseId)}/record`}>
            <Button
              size="sm"
              variant={c.status === "draft" ? "primary" : "secondary"}
              leadingIcon={<Crosshair className="h-3.5 w-3.5" aria-hidden="true" />}
            >
              Pin & record
            </Button>
          </Link>
          <Link href={`/studio/cases/${encodeURIComponent(c.caseId)}`}>
            <Button
              size="sm"
              variant="secondary"
              leadingIcon={<Pencil className="h-3.5 w-3.5" aria-hidden="true" />}
            >
              Details
            </Button>
          </Link>
          <Link href={`/case/${encodeURIComponent(c.caseId)}`}>
            <Button
              size="sm"
              variant="ghost"
              leadingIcon={<Play className="h-3.5 w-3.5" aria-hidden="true" />}
            >
              Preview
            </Button>
          </Link>
          <span className="flex-1" />
          <Button
            size="sm"
            variant="ghost"
            onClick={onPublishToggle}
            loading={busy}
            disabled={busy || !canPublish}
            title={!canPublish ? readiness.nextStepLabel : undefined}
          >
            {c.status === "published" ? "Unpublish" : "Publish"}
          </Button>
          <IconButton
            aria-label={`Delete ${c.title}`}
            size="sm"
            variant="danger"
            onClick={onDelete}
            disabled={busy}
          >
            <Trash2 className="h-4 w-4" aria-hidden="true" />
          </IconButton>
        </div>
      </div>
    </Card>
  );
}

function LoadingGrid() {
  return (
    <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
      {Array.from({ length: 6 }).map((_, i) => (
        <Card key={i} className="flex flex-col gap-3">
          <div className="flex items-start justify-between gap-2">
            <Skeleton className="h-4 w-32" />
            <Skeleton className="h-5 w-16 rounded-md" />
          </div>
          <Skeleton className="h-5 w-24 rounded-md" />
          <Skeleton className="h-3 w-20" />
          <Skeleton className="mt-2 h-8 w-full" />
        </Card>
      ))}
    </div>
  );
}
