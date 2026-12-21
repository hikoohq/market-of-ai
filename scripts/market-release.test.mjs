import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildSyncPayload,
  findMissingSkillZips,
  loadReceiptsFile,
  mergeReceipts,
  notifySyncWebhook,
  receiptFromGitHubRelease,
  signWebhookBody,
  verifyPublicReadback,
} from "./market-release.mjs";
import { sha256 } from "./catalog.mjs";

const COMMIT = "59c1361e6ed0245fec866e44f4b84469de01c1a9";
const ZIP_SHA = "4e803d1e6286a6ab0f64255bacef5c506adf699f1832569fe8e7aa29e080ed4b";
const SAMPLE_ENTRY = {
  repo: "hikoohq/market-of-ai",
  id: "skills/first-batch-notes",
  version: "1.0.0",
  commit_sha: COMMIT,
  kind: "skill_zip",
  filename: "first-batch-notes-1.0.0.zip",
  size: 482,
  sha256: ZIP_SHA,
};

test("findMissingSkillZips detects only unreceipted skill_zip entries", () => {
  const nativeEntry = {
    repo: "hikoohq/market-of-ai",
    id: "mcps/github",
    version: "1.0.0",
    commit_sha: COMMIT,
    kind: "native_file",
  };
  assert.deepEqual(findMissingSkillZips([nativeEntry, SAMPLE_ENTRY], []), [SAMPLE_ENTRY]);
  assert.deepEqual(
    findMissingSkillZips([nativeEntry, SAMPLE_ENTRY], [
      {
        repo: SAMPLE_ENTRY.repo,
        id: SAMPLE_ENTRY.id,
        version: SAMPLE_ENTRY.version,
        commit_sha: SAMPLE_ENTRY.commit_sha,
      },
    ]),
    [],
  );
});

test("receiptFromGitHubRelease enforces immutability, non-draft, tag, size, and sha256", () => {
  const tag = "agora-asset-skills-first-batch-notes-v1.0.0-59c1361e6ed0";
  const goodRelease = {
    id: 12345,
    draft: false,
    immutable: true,
    tag_name: tag,
    assets: [
      {
        id: 67890,
        name: SAMPLE_ENTRY.filename,
        size: SAMPLE_ENTRY.size,
        digest: `sha256:${ZIP_SHA}`,
        state: "uploaded",
        browser_download_url: `https://github.com/hikoohq/market-of-ai/releases/download/${tag}/${SAMPLE_ENTRY.filename}`,
      },
    ],
  };

  const receipt = receiptFromGitHubRelease("hikoohq/market-of-ai", SAMPLE_ENTRY, goodRelease);
  assert.equal(receipt.release_id, 12345);
  assert.equal(receipt.asset_id, 67890);
  assert.equal(receipt.release_immutable, true);
  assert.equal(receipt.sha256, ZIP_SHA);

  assert.throws(
    () => receiptFromGitHubRelease("hikoohq/market-of-ai", SAMPLE_ENTRY, { ...goodRelease, immutable: false }),
    /immutable=false/,
  );
  assert.throws(
    () => receiptFromGitHubRelease("hikoohq/market-of-ai", SAMPLE_ENTRY, { ...goodRelease, draft: true }),
    /draft/,
  );
  assert.throws(
    () =>
      receiptFromGitHubRelease("hikoohq/market-of-ai", SAMPLE_ENTRY, {
        ...goodRelease,
        assets: [{ ...goodRelease.assets[0], size: 999 }],
      }),
    /大小不匹配/,
  );
});

test("mergeReceipts deduplicates idempotently and rejects conflicting immutable receipts", () => {
  const r1 = {
    repo: "hikoohq/market-of-ai",
    id: "skills/b",
    version: "1.0.0",
    commit_sha: COMMIT,
    asset_id: 2,
  };
  const r2 = {
    repo: "hikoohq/market-of-ai",
    id: "skills/a",
    version: "1.0.0",
    commit_sha: COMMIT,
    asset_id: 1,
  };
  const merged = mergeReceipts([r1], [r2, r1]);
  assert.deepEqual(
    merged.map((r) => r.id),
    ["skills/a", "skills/b"],
  );
  assert.throws(() => mergeReceipts([r1], [{ ...r1, asset_id: 999 }]), /回执冲突/);
});

test("loadReceiptsFile handles missing file and structured JSON", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "market-release-test-"));
  try {
    const missing = loadReceiptsFile(path.join(tmpDir, "missing.json"), "hikoohq/market-of-ai");
    assert.deepEqual(missing.receipts, []);

    const file = path.join(tmpDir, "release-receipts.json");
    fs.writeFileSync(file, JSON.stringify({ schema_version: "1.0", repo: "hikoohq/market-of-ai", receipts: [SAMPLE_ENTRY] }));
    const loaded = loadReceiptsFile(file);
    assert.equal(loaded.receipts.length, 1);
    assert.equal(loaded.receipts[0].id, SAMPLE_ENTRY.id);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("notifySyncWebhook and verifyPublicReadback verify HMAC signature and asset digests", async () => {
  const secret = "test-webhook-secret";
  const singleBody = Buffer.from('{"hello":"world"}\n');
  const singleBodyV2 = Buffer.from('{"hello":"world-v2"}\n');
  const zipBody = Buffer.from("PK\x05\x06" + "\0".repeat(18));
  const COMMIT_V2 = "1111111111111111111111111111111111111111";
  let receivedSig = "";
  let receivedBody = "";
  let mockTaxonomy = { catalog_ready: true, catalog_revision: 2, head_sha: COMMIT_V2 };
  let mockSyncResp = { synced_items: 2, catalog_revision: 2, head_sha: COMMIT_V2 };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (req.method === "POST" && url.pathname === "/api/internal/market/sync") {
      receivedSig = req.headers["x-market-signature"] || "";
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        receivedBody = Buffer.concat(chunks).toString("utf8");
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(mockSyncResp));
      });
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/market/taxonomy") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(mockTaxonomy));
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/market/download") {
      const id = url.searchParams.get("id");
      const version = url.searchParams.get("version");
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.end(id === "skills/first-batch-notes" ? zipBody : version === "1.0.1" ? singleBodyV2 : singleBody);
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address();
    const origin = `http://127.0.0.1:${port}`;
    const snapshot = {
      repo: "hikoohq/market-of-ai",
      head_sha: COMMIT_V2,
      catalog_revision: 2,
      items: [{ id: "mcps/github", version: "1.0.1", commit_sha: COMMIT_V2 }],
    };

    const syncRes = await notifySyncWebhook(`${origin}/api/internal/market/sync`, secret, snapshot);
    assert.equal(syncRes.status, 200);
    assert.equal(receivedSig, signWebhookBody(secret, receivedBody));
    assert.equal(JSON.parse(receivedBody).repo, "hikoohq/market-of-ai");

    // Stale webhook response must be rejected even on HTTP 200.
    mockSyncResp = { synced_items: 2, catalog_revision: 1, head_sha: COMMIT };
    await assert.rejects(() => notifySyncWebhook(`${origin}/api/internal/market/sync`, secret, snapshot), /过期修订/);
    mockSyncResp = { synced_items: 2, catalog_revision: 2, head_sha: COMMIT };
    await assert.rejects(() => notifySyncWebhook(`${origin}/api/internal/market/sync`, secret, snapshot), /过期快照/);
    mockSyncResp = { synced_items: 2, catalog_revision: 2, head_sha: COMMIT_V2 };

    const samplePayload = buildSyncPayload(snapshot, "2026-12-07T00:00:00.000Z");
    assert.equal(JSON.parse(samplePayload).catalog_revision, 2);

    const releaseAssets = {
      head_sha: COMMIT_V2,
      entries: [
        {
          id: "mcps/github",
          version: "1.0.0",
          commit_sha: COMMIT,
          kind: "native_file",
          size: singleBody.length,
          sha256: sha256(singleBody),
        },
        {
          id: "mcps/github",
          version: "1.0.1",
          commit_sha: COMMIT_V2,
          kind: "native_file",
          size: singleBodyV2.length,
          sha256: sha256(singleBodyV2),
        },
        {
          id: "skills/first-batch-notes",
          version: "1.0.0",
          commit_sha: COMMIT,
          kind: "skill_zip",
          size: zipBody.length,
          sha256: sha256(zipBody),
        },
      ],
    };

    const readback = await verifyPublicReadback(origin, releaseAssets, snapshot);
    assert.equal(readback.ok, true);
    assert.equal(readback.catalog_revision, 2);
    assert.equal(readback.head_sha, COMMIT_V2);
    assert.equal(readback.checked.length, 3);

    // Fake-green prevention: lagging taxonomy revision or mismatched head_sha must fail even if download returns 200.
    mockTaxonomy = { catalog_ready: true, catalog_revision: 1, head_sha: COMMIT };
    await assert.rejects(() => verifyPublicReadback(origin, releaseAssets, snapshot), /catalog_revision 落后/);
    mockTaxonomy = { catalog_ready: true, catalog_revision: 2, head_sha: COMMIT };
    await assert.rejects(() => verifyPublicReadback(origin, releaseAssets, snapshot), /head_sha 不一致/);
    mockTaxonomy = { catalog_ready: true };
    await assert.rejects(() => verifyPublicReadback(origin, releaseAssets, snapshot), /缺少有效 catalog_revision/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("market-release.mjs --verify-only verifies release-assets.json offline and rejects tampering", () => {
  const scriptPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "market-release.mjs");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "market-release-verify-only-"));
  try {
    const git = (...args) =>
      execFileSync("git", args, {
        cwd: tmpDir,
        encoding: "utf8",
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      }).trim();
    git("init", "-q");
    git("config", "user.name", "test");
    git("config", "user.email", "test@example.com");

    const pkgDir = path.join(tmpDir, "mcps", "sample-mcp");
    fs.mkdirSync(pkgDir, { recursive: true });
    const mcpJson = JSON.stringify({ name: "sample", transport: "stdio", command: "node" }, null, 2) + "\n";
    const manifestObj = {
      schema_version: "1.0",
      id: "mcps/sample-mcp",
      type: "mcp",
      market_group: "gear",
      name: "Sample MCP",
      version: "1.0.0",
      owner_github: "official",
      summary: "Sample",
      categories: ["研发"],
      tags: [],
      license: "MIT",
      permissions: { shell: false, network: false, filesystem: "none", env: [] },
      dependencies: {},
      entrypoints: { mcp: "mcp.json" },
    };
    fs.writeFileSync(path.join(pkgDir, "manifest.json"), JSON.stringify(manifestObj, null, 2) + "\n");
    fs.writeFileSync(path.join(pkgDir, "mcp.json"), mcpJson);
    git("add", ".");
    git("commit", "-q", "-m", "init sample mcp");
    const commitSha = git("rev-parse", "HEAD");

    const manifestBytes = fs.readFileSync(path.join(pkgDir, "manifest.json"));
    const mcpBytes = fs.readFileSync(path.join(pkgDir, "mcp.json"));
    const filesHash = sha256(
      JSON.stringify([
        ["manifest.json", "100644", sha256(manifestBytes)],
        ["mcp.json", "100644", sha256(mcpBytes)],
      ]),
    );
    const contentSha = sha256(JSON.stringify(["agora-package-v1", filesHash, []]));

    fs.writeFileSync(
      path.join(tmpDir, "manifest.json"),
      JSON.stringify(
        {
          repo: "hikoohq/market-of-ai",
          head_sha: commitSha,
          releases: [
            {
              id: "mcps/sample-mcp",
              version: "1.0.0",
              commit_sha: commitSha,
              content_sha256: contentSha,
              dependency_lock: [],
              source: "official",
            },
          ],
        },
        null,
        2,
      ) + "\n",
    );

    // Generate release-assets.json and release-receipts.json
    execFileSync(process.execPath, [scriptPath, "--repo", tmpDir], { encoding: "utf8" });

    // --verify-only passes on untouched release-assets.json
    const out = execFileSync(process.execPath, [scriptPath, "--repo", tmpDir, "--verify-only"], {
      encoding: "utf8",
    });
    const parsed = JSON.parse(out);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.mode, "verify_only");
    assert.equal(parsed.count, 1);

    // --verify-only rejects tampered release-assets.json
    const assetsPath = path.join(tmpDir, "release-assets.json");
    const tampered = JSON.parse(fs.readFileSync(assetsPath, "utf8"));
    tampered.entries[0].sha256 = "0".repeat(64);
    fs.writeFileSync(assetsPath, JSON.stringify(tampered));
    assert.throws(
      () =>
        execFileSync(process.execPath, [scriptPath, "--repo", tmpDir, "--verify-only"], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        }),
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
