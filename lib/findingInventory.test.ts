import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { Case } from "./types";
import { anchorFromFinding } from "./findingContent";
import { readFindingInventory, resetFindingInventoryCache } from "./findingInventory";

const fixture = JSON.parse(readFileSync("fixtures/synthetic/case.json", "utf8")) as Case;
const rows = JSON.parse(readFileSync("fixtures/synthetic/study.json", "utf8")).instances
  .filter((i: { seriesUID: string }) => i.seriesUID === fixture.findings[0].seriesInstanceUID)
  .map((i: { metadata: unknown }) => i.metadata);
const anchor = anchorFromFinding({ ...fixture.findings[0], frameNumber: 1 })!;

test("readFindingInventory deduplicates concurrent fetches and caches when TTL is set", async () => {
  let requests = 0;
  const server = createServer((_req, res) => {
    requests += 1;
    setTimeout(() => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(rows));
    }, 25);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const prevUrl = process.env.ORTHANC_URL;
  const prevBackend = process.env.DICOMWEB_BACKEND;
  const prevTtl = process.env.FINDING_INVENTORY_TTL_MS;
  process.env.DICOMWEB_BACKEND = "orthanc";
  process.env.ORTHANC_URL = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  resetFindingInventoryCache();

  try {
    // 1. Concurrent callers share one archive request even with TTL = 0.
    process.env.FINDING_INVENTORY_TTL_MS = "0";
    const [a, b, c] = await Promise.all([
      readFindingInventory(anchor),
      readFindingInventory(anchor),
      readFindingInventory(anchor),
    ]);
    assert.equal(requests, 1, "concurrent reads should coalesce into one request");
    assert.deepEqual(a, b);
    assert.deepEqual(b, c);

    // 2. With TTL = 0, a subsequent sequential read hits the archive fresh.
    await readFindingInventory(anchor);
    assert.equal(requests, 2);

    // 3. With TTL > 0, subsequent reads within TTL are served from memory.
    process.env.FINDING_INVENTORY_TTL_MS = "30000";
    await readFindingInventory(anchor);
    assert.equal(requests, 3);
    await readFindingInventory(anchor);
    await readFindingInventory(anchor);
    assert.equal(requests, 3, "TTL-cached reads should not re-fetch metadata");
  } finally {
    resetFindingInventoryCache();
    if (prevUrl === undefined) delete process.env.ORTHANC_URL;
    else process.env.ORTHANC_URL = prevUrl;
    if (prevBackend === undefined) delete process.env.DICOMWEB_BACKEND;
    else process.env.DICOMWEB_BACKEND = prevBackend;
    if (prevTtl === undefined) delete process.env.FINDING_INVENTORY_TTL_MS;
    else process.env.FINDING_INVENTORY_TTL_MS = prevTtl;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
