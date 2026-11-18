"use client";

// Admin console: Cases (org oversight), Teachers (verification placeholder),
// Platform (super-admin tools on the roadmap). Auth gates land via lib/auth.

import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import { CircleAlert, LayoutGrid, Users } from "lucide-react";
import {
  Breadcrumbs,
  Button,
  EmptyState,
  Input,
  Modal,
  PageContainer,
  Select,
  Skeleton,
  Tabs,
  useToast,
} from "@/components/ui";
import { PageHeader } from "@/components/AppShell";
import { useCallbackRef } from "./useCallbackRef";
import { CaseList } from "./CaseList";
import { EditCaseModal } from "./EditCaseModal";
import { TeachersQueue } from "./TeachersQueue";
import { PlatformPanel } from "./PlatformPanel";
import { MembersPanel } from "./MembersPanel";
import {
  deleteCase as apiDeleteCase,
  fetchAuthors,
  fetchCases,
  fetchPatients,
  updateCase as apiUpdateCase,
} from "./api";
import type { AdminCaseRow, Author, Case, CaseStatus, Patient } from "./types";

type Filter = "all" | CaseStatus;
type Section = "cases" | "teachers" | "members" | "platform";

export function AdminConsole() {
  const { toast } = useToast();
  const [cases, setCases] = useState<AdminCaseRow[]>([]);
  const [patients, setPatients] = useState<Patient[]>([]);
  const [authors, setAuthors] = useState<Author[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>("all");
  const [query, setQuery] = useState("");
  const [modalityFilter, setModalityFilter] = useState("all");
  const [section, setSection] = useState<Section>("cases");
  const [platformStaff, setPlatformStaff] = useState(false);
  const sectionTouched = useRef(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  const [editId, setEditId] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<AdminCaseRow | null>(null);
  const [deleting, setDeleting] = useState(false);

  const reload = useCallbackRef(async () => {
    try {
      const [cs, ps, au] = await Promise.all([fetchCases(), fetchPatients(), fetchAuthors()]);
      setCases(cs);
      setPatients(ps);
      setAuthors(au);
      setLoadError(null);
    } catch (e) {
      setLoadError((e as Error).message);
    } finally {
      setLoading(false);
    }
  });

  useEffect(() => {
    reload();
  }, [reload]);

  useEffect(() => {
    let alive = true;
    fetch("/api/me")
      .then(async (res) => {
        if (!res.ok) return null;
        return res.json() as Promise<{ user?: { platformRole?: string | null } | null }>;
      })
      .then((data) => {
        if (!alive || data?.user?.platformRole !== "super_admin") return;
        setPlatformStaff(true);
        if (!sectionTouched.current) setSection("platform");
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);

  const counts = useMemo(
    () => ({
      all: cases.length,
      draft: cases.filter((c) => c.status === "draft").length,
      published: cases.filter((c) => c.status === "published").length,
    }),
    [cases]
  );

  const modalities = useMemo(() => {
    const set = new Set<string>();
    for (const c of cases) {
      const m = c.modality?.trim();
      if (m) set.add(m);
    }
    return [...set].sort();
  }, [cases]);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return cases.filter((c) => {
      if (filter !== "all" && c.status !== filter) return false;
      if (modalityFilter !== "all" && c.modality !== modalityFilter) return false;
      if (!q) return true;
      return [c.title, c.caseId, c.modality, c.specialty ?? "", c.patientName ?? ""]
        .join(" ")
        .toLowerCase()
        .includes(q);
    });
  }, [cases, filter, modalityFilter, query]);

  const hasFilters = filter !== "all" || modalityFilter !== "all" || query.trim() !== "";
  function clearFilters() {
    setFilter("all");
    setModalityFilter("all");
    setQuery("");
  }

  function mergeCase(updated: Case) {
    setCases((prev) =>
      prev.map((c) =>
        c.caseId === updated.caseId
          ? {
              ...c,
              ...updated,
              patientName:
                patients.find((p) => p.id === updated.patientId)?.displayName ?? c.patientName,
              studyCount: updated.studyRefs?.length ?? 0,
              findingCount: updated.findings.length,
            }
          : c
      )
    );
  }

  async function togglePublish(c: AdminCaseRow) {
    const next: CaseStatus = c.status === "published" ? "draft" : "published";
    setBusyId(c.caseId);
    setCases((prev) => prev.map((x) => (x.caseId === c.caseId ? { ...x, status: next } : x)));
    try {
      await apiUpdateCase(c.caseId, { status: next });
      toast({
        title: next === "published" ? "Case published" : "Case unpublished",
        description: next === "published" ? "Students can now see this case." : "This case is hidden from students.",
        variant: "success",
      });
    } catch (e) {
      setCases((prev) => prev.map((x) => (x.caseId === c.caseId ? { ...x, status: c.status } : x)));
      toast({ title: "Could not update status", description: (e as Error).message, variant: "danger" });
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
      toast({ title: "Case deleted", description: `"${target.title}" removed.`, variant: "success" });
      setPendingDelete(null);
    } catch (e) {
      toast({ title: "Could not delete case", description: (e as Error).message, variant: "danger" });
    } finally {
      setDeleting(false);
    }
  }

  return (
    <>
      <PageHeader
        breadcrumbs={<Breadcrumbs items={[{ label: "Home", href: "/" }, { label: "Admin" }]} />}
        title="Admin"
        description={
          platformStaff
            ? "Every teacher, their org, their cases, and learner activity. Grant another platform admin from the Platform tab."
            : "This organization's cases, teachers, and members. A platform admin sees every org."
        }
        actions={
          <Link href="/studio/new">
            <Button leadingIcon={<LayoutGrid className="h-4 w-4" aria-hidden="true" />}>New case</Button>
          </Link>
        }
      >
        <Tabs
          variant="underline"
          value={section}
          onValueChange={(v) => {
            sectionTouched.current = true;
            setSection(v as Section);
          }}
          items={[
            { value: "cases", label: "Cases", icon: <LayoutGrid className="h-4 w-4" />, count: loading ? undefined : cases.length },
            { value: "teachers", label: "Teachers", icon: <Users className="h-4 w-4" />, count: loading ? undefined : authors.length },
            { value: "members", label: "Members" },
            { value: "platform", label: "Platform" },
          ]}
        />
        {section === "cases" && !loading && !loadError && cases.length > 0 && (
          <div className="mt-4 flex flex-wrap items-center gap-3">
            <Tabs
              value={filter}
              onValueChange={(v) => setFilter(v as Filter)}
              items={[
                { value: "all", label: "All", count: counts.all },
                { value: "published", label: "Published", count: counts.published },
                { value: "draft", label: "Drafts", count: counts.draft },
              ]}
            />
            <div className="min-w-[13rem] flex-1 sm:max-w-xs">
              <Input
                type="search"
                aria-label="Search admin cases"
                placeholder="Search title, patient, modality, or ID"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </div>
            {modalities.length > 0 && (
              <div className="min-w-[9rem]">
                <Select
                  aria-label="Filter by modality"
                  value={modalityFilter}
                  onChange={(e) => setModalityFilter(e.target.value)}
                >
                  <option value="all">All modalities</option>
                  {modalities.map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                </Select>
              </div>
            )}
            <span className="text-xs tabular-nums text-muted">
              Showing {visible.length} of {cases.length}
            </span>
            {hasFilters && (
              <Button size="sm" variant="ghost" onClick={clearFilters}>
                Clear filters
              </Button>
            )}
          </div>
        )}
      </PageHeader>

      <PageContainer className="flex flex-col gap-10">
        {section === "platform" ? (
          <PlatformPanel />
        ) : section === "members" ? (
          <MembersPanel />
        ) : section === "teachers" ? (
          <TeachersQueue
            authors={authors}
            loading={loading}
            error={loadError}
            onRetry={() => {
              setLoading(true);
              reload();
            }}
            onUpdated={(updated) => {
              setAuthors((prev) =>
                prev.map((a) => (a.id === updated.id ? { ...a, ...updated } : a))
              );
            }}
          />
        ) : loading ? (
          <LoadingList />
        ) : loadError ? (
          <EmptyState
            icon={<CircleAlert aria-hidden="true" />}
            title="Couldn't load cases"
            description={loadError}
            action={
              <Button
                variant="secondary"
                onClick={() => {
                  setLoading(true);
                  reload();
                }}
              >
                Retry
              </Button>
            }
          />
        ) : cases.length === 0 ? (
          <EmptyState
            icon={<LayoutGrid aria-hidden="true" />}
            title="No cases yet"
            description="Cases created in Studio will appear here for oversight."
            action={
              <Link href="/studio/new">
                <Button>Create a case</Button>
              </Link>
            }
          />
        ) : visible.length === 0 ? (
          <EmptyState
            title="No matching cases"
            description="Try clearing your search or status filter."
            action={
              hasFilters ? (
                <Button variant="secondary" onClick={clearFilters}>
                  Clear filters
                </Button>
              ) : undefined
            }
          />
        ) : (
          <CaseList
            cases={visible}
            busyId={busyId}
            onEdit={(c) => setEditId(c.caseId)}
            onTogglePublish={togglePublish}
            onDelete={(c) => setPendingDelete(c)}
          />
        )}
      </PageContainer>

      <EditCaseModal
        caseId={editId}
        authors={authors}
        onClose={() => setEditId(null)}
        onSaved={(updated) => {
          mergeCase(updated);
          setEditId(null);
        }}
      />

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
    </>
  );
}

function LoadingList() {
  return (
    <div className="overflow-hidden rounded-xl border border-subtle bg-elevated">
      <ul className="divide-y divide-subtle">
        {Array.from({ length: 5 }).map((_, i) => (
          <li key={i} className="flex items-center gap-4 px-4 py-4">
            <div className="min-w-0 flex-1">
              <Skeleton className="h-4 w-48" />
              <Skeleton className="mt-2 h-3 w-32" />
            </div>
            <Skeleton className="h-6 w-20" />
            <Skeleton className="h-8 w-24" />
          </li>
        ))}
      </ul>
    </div>
  );
}
