import { NextRequest, NextResponse } from "next/server";
import { requireAuthorOrg } from "@/lib/auth";
import { captureMedia } from "@/lib/journal/storage";
import { captureHttpError } from "@/lib/journal/http";
import { CaptureError } from "@/lib/journal/manifest";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function rangedMediaResponse(
  req: NextRequest,
  bytes: Buffer,
  mimeType: string
): NextResponse {
  const total = bytes.length;
  const baseHeaders: Record<string, string> = {
    "Content-Type": mimeType,
    "Cache-Control": "private, no-store",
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

export async function GET(req: NextRequest, { params }: { params: { caseId: string; sessionId: string } }) {
  try {
    const orgId = await requireAuthorOrg(), stream = req.nextUrl.searchParams.get("stream");
    if (stream !== "audio" && stream !== "video") throw new CaptureError("Choose audio or video");
    // Author review is allowed before the PHI checkbox; model use is gated separately.
    const media = await captureMedia(orgId, params.caseId, params.sessionId, stream);
    return rangedMediaResponse(req, media.bytes, media.mimeType);
  } catch (error) { return captureHttpError(error); }
}
