// GET /api/audio/[id] — serve a stored narration clip.
//
// Same-origin so the student replay <audio> loads it with no CORS and no
// storage credentials. Bytes come from the storage seam (lib/audioStore).

import { NextRequest, NextResponse } from "next/server";
import { evaluateAudioReadAccess } from "@/lib/audioAccess";
import { getAudioWithMeta } from "@/lib/audioStore";
import { getSession } from "@/lib/auth";
import { SHARE_COOKIE, isShareToken } from "@/lib/caseShare";
import { getCaseForOrg, resolveShareAccess } from "@/lib/cases";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function rangedMediaResponse(
  req: NextRequest,
  bytes: Buffer,
  mimeType: string,
  cacheControl: string
): NextResponse {
  const total = bytes.length;
  const baseHeaders: Record<string, string> = {
    "Content-Type": mimeType,
    "Cache-Control": cacheControl,
    Vary: "Cookie",
    "X-Content-Type-Options": "nosniff",
    "Accept-Ranges": "bytes",
  };

  const rangeHeader = req.headers.get("range");
  if (!rangeHeader || !/^bytes=/i.test(rangeHeader.trim())) {
    return new NextResponse(new Uint8Array(bytes), {
      status: 200,
      headers: { ...baseHeaders, "Content-Length": String(total) },
    });
  }

  const spec = rangeHeader.trim().slice(6).trim();
  if (spec.includes(",")) {
    return new NextResponse(new Uint8Array(bytes), {
      status: 200,
      headers: { ...baseHeaders, "Content-Length": String(total) },
    });
  }

  const match = /^(\d*)-(\d*)$/.exec(spec);
  if (!match || (!match[1] && !match[2]) || total === 0) {
    return new NextResponse(null, {
      status: 416,
      headers: { ...baseHeaders, "Content-Range": `bytes */${total}` },
    });
  }

  let start: number;
  let end: number;
  if (!match[1]) {
    const suffix = Number(match[2]);
    if (!Number.isInteger(suffix) || suffix <= 0) {
      return new NextResponse(null, {
        status: 416,
        headers: { ...baseHeaders, "Content-Range": `bytes */${total}` },
      });
    }
    start = Math.max(0, total - suffix);
    end = total - 1;
  } else {
    start = Number(match[1]);
    end = match[2] ? Math.min(Number(match[2]), total - 1) : total - 1;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start >= total || start > end) {
      return new NextResponse(null, {
        status: 416,
        headers: { ...baseHeaders, "Content-Range": `bytes */${total}` },
      });
    }
  }

  const slice = bytes.subarray(start, end + 1);
  return new NextResponse(new Uint8Array(slice), {
    status: 206,
    headers: {
      ...baseHeaders,
      "Content-Range": `bytes ${start}-${end}/${total}`,
      "Content-Length": String(slice.length),
    },
  });
}

export async function GET(
  req: NextRequest,
  { params }: { params: { id: string } }
) {
  const session = await getSession();
  const shareCookie = req.cookies.get(SHARE_COOKIE)?.value;
  const share =
    shareCookie && isShareToken(shareCookie) ? await resolveShareAccess(shareCookie) : null;

  if (!session && !share) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const clip = await getAudioWithMeta(params.id);
  if (!clip) {
    return NextResponse.json({ error: "Audio not found" }, { status: 404 });
  }

  const decision = await evaluateAudioReadAccess({
    meta: clip.meta,
    session,
    share: share ? { orgId: share.orgId, caseId: share.caseId } : null,
    getCase: (orgId, caseId) => getCaseForOrg(orgId, caseId),
  });
  if (!decision.allowed) {
    return NextResponse.json(
      { error: decision.status === 401 ? "Unauthorized" : "Forbidden" },
      { status: decision.status }
    );
  }

  return rangedMediaResponse(req, clip.bytes, clip.mimeType, decision.cacheControl);
}
