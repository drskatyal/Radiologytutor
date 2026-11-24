// Operational readiness check.
// Strictly gated by TRUSTED_PROXY_SECRET (x-flowrad-proxy-secret) or an
// authenticated platform super_admin session. Never exposes secret values,
// database URIs, credentials, or internal stack traces.

import { createHash, timingSafeEqual } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { isPlatformSuperAdmin } from "@/lib/authRoles";
import {
  ProductionEnvError,
  readGcsBucket,
  requiresCloudStorage,
  validateProductionEnv,
} from "@/lib/envSchema";
import { imagingBackend, imagingConfigured } from "@/lib/imagingBackend";
import { getDb, mongoConfigured } from "@/lib/mongo";
import { PROXY_SECRET_HEADER } from "@/lib/trustedHost";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" } as const;
const MONGO_PING_TIMEOUT_MS = 3_000;

function matchesProxySecret(headers: Headers): boolean {
  const expected = process.env.TRUSTED_PROXY_SECRET?.trim();
  const supplied = headers.get(PROXY_SECRET_HEADER);
  if (!expected || !supplied || supplied.length > 4096) return false;
  const a = createHash("sha256").update(expected).digest();
  const b = createHash("sha256").update(supplied).digest();
  return timingSafeEqual(a, b);
}

async function pingMongoWithTimeout(): Promise<boolean> {
  const db = await getDb();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      db.command({ ping: 1 }),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("ping_timeout")), MONGO_PING_TIMEOUT_MS);
      }),
    ]);
    return true;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function GET(req: NextRequest): Promise<NextResponse> {
  if (!matchesProxySecret(req.headers)) {
    const session = await getSession();
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: NO_STORE });
    }
    if (!isPlatformSuperAdmin(session.user.platformRole)) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403, headers: NO_STORE });
    }
  }

  const isProdOrCloudRun =
    process.env.NODE_ENV === "production" || Boolean(process.env.K_SERVICE?.trim());

  let envCheck: { ok: boolean; mode: "production" | "development"; missing?: string[]; invalid?: string[] };
  if (isProdOrCloudRun) {
    try {
      validateProductionEnv(process.env);
      envCheck = { ok: true, mode: "production" };
    } catch (err) {
      if (err instanceof ProductionEnvError) {
        envCheck = {
          ok: false,
          mode: "production",
          missing: err.missing,
          invalid: err.invalid,
        };
      } else {
        envCheck = { ok: false, mode: "production" };
      }
    }
  } else {
    envCheck = { ok: true, mode: "development" };
  }

  let mongoCheck: { ok: boolean; mode: "mongodb" | "local_file_store" | "unconfigured"; error?: string };
  if (mongoConfigured()) {
    try {
      await pingMongoWithTimeout();
      mongoCheck = { ok: true, mode: "mongodb" };
    } catch {
      mongoCheck = { ok: false, mode: "mongodb", error: "ping_failed" };
    }
  } else if (isProdOrCloudRun) {
    mongoCheck = { ok: false, mode: "unconfigured", error: "MONGODB_URI is required" };
  } else {
    mongoCheck = { ok: true, mode: "local_file_store" };
  }

  const backend = imagingBackend();
  const archiveConfigured = imagingConfigured();
  const imagingCheck = {
    ok: isProdOrCloudRun ? backend === "healthcare" && archiveConfigured : archiveConfigured,
    backend,
    configured: archiveConfigured,
  };

  let bucketValid = false;
  let bucketMalformed = false;
  try {
    bucketValid = Boolean(readGcsBucket());
  } catch {
    bucketMalformed = true;
  }
  const cloudStorageRequired = requiresCloudStorage();
  const storageCheck = {
    ok: !bucketMalformed && (!cloudStorageRequired || bucketValid),
    bucketConfigured: bucketValid,
    required: cloudStorageRequired,
    ...(bucketMalformed ? { error: "invalid_bucket_name" } : {}),
  };

  const ready = envCheck.ok && mongoCheck.ok && imagingCheck.ok && storageCheck.ok;
  return NextResponse.json(
    {
      status: ready ? "ready" : "not_ready",
      checks: {
        env: envCheck,
        mongo: mongoCheck,
        imaging: imagingCheck,
        storage: storageCheck,
      },
    },
    { status: ready ? 200 : 503, headers: NO_STORE }
  );
}
