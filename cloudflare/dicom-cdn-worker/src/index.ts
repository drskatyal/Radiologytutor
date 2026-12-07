interface CfR2Object {
  size: number;
  body: ReadableStream<Uint8Array> | null;
}

interface CfR2Bucket {
  get(key: string, options?: { range?: { offset: number; length: number } }): Promise<CfR2Object | null>;
  put(
    key: string,
    value: ArrayBuffer | ArrayBufferView | ReadableStream<Uint8Array>,
    options?: { httpMetadata?: { contentType?: string; cacheControl?: string } }
  ): Promise<unknown>;
}

interface CfExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
}

export interface Env {
  DICOM_BUCKET: CfR2Bucket;
  ORIGIN_BASE_URL: string;
  ALLOWED_ORIGINS: string;
  DICOM_CDN_KEY_NAME: string;
  DICOM_CDN_KEY: string;
  DICOM_CDN_ORIGIN_SECRET: string;
}

const IMMUTABLE_CACHE = "public, max-age=31536000, immutable";

function corsHeaders(req: Request, env: Env): Record<string, string> {
  const origin = req.headers.get("Origin") ?? "";
  const allowed = env.ALLOWED_ORIGINS.split(",").map((s) => s.trim()).filter(Boolean);
  const matched = allowed.includes(origin) ? origin : allowed[0] || "https://learn.flowrad.ai";
  return {
    "Access-Control-Allow-Origin": matched,
    "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
    "Access-Control-Allow-Headers": "Range",
    "Access-Control-Expose-Headers": "Content-Range, Content-Length, Accept-Ranges, ETag, X-Cache",
    "Vary": "Origin",
  };
}

function fromBase64Url(text: string): Uint8Array {
  const b64 = text.trim().replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function toBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_");
}

function timingSafeEqualStr(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function verifySignedPrefix(url: URL, env: Env): Promise<boolean> {
  const urlPrefixB64 = url.searchParams.get("URLPrefix");
  const expiresRaw = url.searchParams.get("Expires");
  const keyName = url.searchParams.get("KeyName");
  const signature = url.searchParams.get("Signature");
  if (!urlPrefixB64 || !expiresRaw || !keyName || !signature) return false;
  if (keyName !== env.DICOM_CDN_KEY_NAME) return false;

  const expires = Number(expiresRaw);
  if (!Number.isFinite(expires) || expires < Math.floor(Date.now() / 1000)) return false;

  let decodedPrefix: string;
  try {
    decodedPrefix = new TextDecoder().decode(fromBase64Url(urlPrefixB64));
  } catch {
    return false;
  }
  const fullPathUrl = `${url.origin}${url.pathname}`;
  if (!fullPathUrl.startsWith(decodedPrefix) || !decodedPrefix.endsWith("/")) return false;

  const policy = `URLPrefix=${urlPrefixB64}&Expires=${expiresRaw}&KeyName=${keyName}`;
  const keyBytes = fromBase64Url(env.DICOM_CDN_KEY);
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    keyBytes.buffer.slice(keyBytes.byteOffset, keyBytes.byteOffset + keyBytes.byteLength) as ArrayBuffer,
    { name: "HMAC", hash: "SHA-1" },
    false,
    ["sign"]
  );
  const expectedSig = new Uint8Array(
    await crypto.subtle.sign("HMAC", cryptoKey, new TextEncoder().encode(policy))
  );
  return timingSafeEqualStr(signature, toBase64Url(expectedSig));
}

function parseRangeHeader(header: string | null): { start: number; end: number } | null {
  if (!header) return null;
  const m = /^bytes=(\d+)-(\d+)$/.exec(header.trim());
  if (!m) return null;
  const start = Number(m[1]);
  const end = Number(m[2]);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  return { start, end };
}

export default {
  async fetch(req: Request, env: Env, ctx: CfExecutionContext): Promise<Response> {
    const cors = corsHeaders(req, env);
    if (req.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: { ...cors, "Access-Control-Max-Age": "86400" } });
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      return new Response("Method not allowed", { status: 405, headers: cors });
    }

    const url = new URL(req.url);
    if (!(await verifySignedPrefix(url, env))) {
      return new Response("Forbidden", { status: 403, headers: cors });
    }

    const key = url.pathname.replace(/^\/+/, "");
    if (!key || key.includes("..")) {
      return new Response("Not found", { status: 404, headers: cors });
    }

    const range = parseRangeHeader(req.headers.get("Range"));

    // 1. Check Cloudflare Edge Cache for non-range immutable objects (or range-specific cache key).
    const cache = (caches as unknown as { default: Cache }).default;
    const cacheKey = new Request(
      `${url.origin}/${key}${range ? `?r=${range.start}-${range.end}` : ""}`,
      { method: "GET" }
    );
    const edgeHit = await cache.match(cacheKey);
    if (edgeHit) {
      const headers = new Headers(edgeHit.headers);
      for (const [k, v] of Object.entries(cors)) headers.set(k, v);
      headers.set("X-Cache", "HIT-EDGE");
      return new Response(req.method === "HEAD" ? null : edgeHit.body, { status: edgeHit.status, headers });
    }

    // 2. Check Cloudflare R2 (supports native byte-range reads!).
    const r2Obj = range
      ? await env.DICOM_BUCKET.get(key, {
          range: { offset: range.start, length: range.end - range.start + 1 },
        })
      : await env.DICOM_BUCKET.get(key);

    if (r2Obj) {
      const headers = new Headers(cors);
      headers.set("Content-Type", "application/octet-stream");
      headers.set("Cache-Control", IMMUTABLE_CACHE);
      headers.set("Accept-Ranges", "bytes");
      headers.set("X-Cache", "HIT-R2");
      const status = range ? 206 : 200;
      if (range) {
        const len = range.end - range.start + 1;
        headers.set("Content-Range", `bytes ${range.start}-${range.end}/${r2Obj.size}`);
        headers.set("Content-Length", String(len));
      } else {
        headers.set("Content-Length", String(r2Obj.size));
      }
      const resp = new Response(req.method === "HEAD" ? null : r2Obj.body, { status, headers });
      if (req.method === "GET") ctx.waitUntil(cache.put(cacheKey, resp.clone()));
      return resp;
    }

    // 3. R2 miss: pull full immutable object from Cloud Run origin once, backfill R2 + Edge Cache.
    const originUrl = `${env.ORIGIN_BASE_URL.replace(/\/+$/, "")}/api/dicom-cdn/files/${key}`;
    const originResp = await fetch(originUrl, {
      headers: { "x-dicom-cdn-origin-secret": env.DICOM_CDN_ORIGIN_SECRET },
    });
    if (!originResp.ok) {
      return new Response("Not found", { status: originResp.status === 404 ? 404 : 502, headers: cors });
    }
    const fullBytes = new Uint8Array(await originResp.arrayBuffer());
    ctx.waitUntil(
      env.DICOM_BUCKET.put(key, fullBytes, {
        httpMetadata: { contentType: "application/octet-stream", cacheControl: IMMUTABLE_CACHE },
      })
    );

    const headers = new Headers(cors);
    headers.set("Content-Type", "application/octet-stream");
    headers.set("Cache-Control", IMMUTABLE_CACHE);
    headers.set("Accept-Ranges", "bytes");
    headers.set("X-Cache", "MISS-ORIGIN");

    if (range) {
      const slice = fullBytes.subarray(range.start, range.end + 1);
      headers.set("Content-Range", `bytes ${range.start}-${range.start + slice.byteLength - 1}/${fullBytes.byteLength}`);
      headers.set("Content-Length", String(slice.byteLength));
      const resp = new Response(req.method === "HEAD" ? null : slice, { status: 206, headers });
      if (req.method === "GET") ctx.waitUntil(cache.put(cacheKey, resp.clone()));
      return resp;
    }

    headers.set("Content-Length", String(fullBytes.byteLength));
    const resp = new Response(req.method === "HEAD" ? null : fullBytes, { status: 200, headers });
    if (req.method === "GET") ctx.waitUntil(cache.put(cacheKey, resp.clone()));
    return resp;
  },
};
