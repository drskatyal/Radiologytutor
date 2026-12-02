// POST /api/admin/warm-bundles — queue HTJ2K + preview bundle conversion for
// every case in the caller's org so all cases open immediately.
// GET  /api/admin/warm-bundles — inspect current background queue state.

import { NextResponse } from "next/server";
import { jsonAuthError, requireAuthorOrg } from "@/lib/auth";
import { listCasesForOrg } from "@/lib/cases";
import { bundleQueueStatus, warmCaseBundles, type BundleWarmRef } from "@/lib/dicomCdn/jobs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  try {
    await requireAuthorOrg();
    return NextResponse.json(bundleQueueStatus(), { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    const authRes = jsonAuthError(err);
    if (authRes) return authRes;
    return NextResponse.json({ error: "Unable to read warm queue status." }, { status: 500 });
  }
}

export async function POST() {
  try {
    const orgId = await requireAuthorOrg();
    const cases = await listCasesForOrg(orgId, {});
    const refs: BundleWarmRef[] = [];
    for (const c of cases) {
      const byStudy = new Map<string, Set<string>>();
      const add = (study?: string, series?: string) => {
        const st = study?.trim();
        if (!st) return;
        const set = byStudy.get(st) ?? new Set<string>();
        if (series?.trim()) set.add(series.trim());
        byStudy.set(st, set);
      };
      for (const ref of c.studyRefs ?? []) {
        if (!ref.seriesInstanceUIDs?.length) add(ref.studyInstanceUID);
        for (const s of ref.seriesInstanceUIDs ?? []) add(ref.studyInstanceUID, s);
      }
      for (const f of c.findings ?? []) {
        add(f.studyInstanceUID ?? c.studyRefs?.[0]?.studyInstanceUID, f.seriesInstanceUID);
      }
      for (const [studyInstanceUID, series] of byStudy) {
        refs.push({ studyInstanceUID, seriesInstanceUIDs: [...series] });
      }
    }
    const summary = await warmCaseBundles(refs);
    return NextResponse.json(
      { ...summary, queue: bundleQueueStatus() },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (err) {
    const authRes = jsonAuthError(err);
    if (authRes) return authRes;
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to queue case warming." },
      { status: 500 }
    );
  }
}
