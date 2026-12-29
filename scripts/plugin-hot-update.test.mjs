import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, createHmac, createPrivateKey, createPublicKey, verify } from "node:crypto";
import { once } from "node:events";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { gunzipSync } from "node:zlib";
import {
  canonicalJson, manifestStatement, payloadSha256, releaseStatement, REPO, signManifest, signStatement, verifyManifest,
} from "./plugin-hot-update/contract.mjs";

const cli = fileURLToPath(new URL("./plugin-hot-update.mjs", import.meta.url));
const exec = promisify(execFile);
const sourceCommit = "12".repeat(20);
const seed = "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60"; // RFC 8032 test seed.
const key = createPrivateKey({ key: Buffer.from("302e020100300506032b657004220420" + seed, "hex"), format: "der", type: "pkcs8" });
const publicKey = createPublicKey(key);
const release = { pluginId: "hikoo.gate-of-ai", version: "0.1.13", target: "any", sha256: "ab".repeat(32) };
const releaseVector = '{"pluginId":"hikoo.gate-of-ai","version":"0.1.13","target":"any","sha256":"abababababababababababababababababababababababababababababababab"}';
const releaseSignature = "yyKpfL5Tvp/y2KdjTofc1k4bKP39mP7SjyssSoHAjYAJE5i7prTh+UjUaqTh8UFUw24Y0JSwi/D6Gk2GFfNhDg==";
const manifestDigest = "9ead2b4e1ace144192559475bc6c0baf5e3776dfa04dedc9cdf50ac05a928c53";
const manifestSignature = "kbFW3jd1GG3BGiMe3pHMjj1kKA7R323hO+pkP+mV+I3B5iGEtI7+CJ6Cg43uLgdj15ekjgRM7jg83bIk6bJmDQ==";
const time = "2026-12-29T11:00:00Z";
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const readJson = file => JSON.parse(readFileSync(file));
const writeJson = (file, value) => writeFileSync(file, JSON.stringify(value));

function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), "plugin-hot-update-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pem = join(dir, "test-private.pem");
  const pub = join(dir, "test-public.pem");
  writeFileSync(pem, key.export({ format: "pem", type: "pkcs8" }), { mode: 0o600 });
  writeFileSync(pub, publicKey.export({ format: "pem", type: "spki" }));
  return { dir, pem, pub };
}

async function run(...args) {
  const { stdout } = await exec(process.execPath, [cli, ...args]);
  return JSON.parse(stdout);
}

async function reject(t, pattern, ...args) {
  await assert.rejects(run(...args), error => {
    assert.equal(error.code, 1);
    assert.match(error.stderr, pattern);
    t.diagnostic(error.stderr.trim());
    return true;
  });
}

function fakePlugin(dir, plugin = {}, pkg = {}) {
  const path = join(dir, "plugin");
  mkdirSync(join(path, "dist"), { recursive: true });
  mkdirSync(join(path, "ui"));
  writeJson(join(path, "plugin.json"), {
    manifestVersion: 1, protocolMajor: 1, id: release.pluginId, version: release.version, kind: "composite",
    name: "Hot update fixture", entry: { module: "./dist/index.js" }, ui: { entry: "ui/index.html" }, ...plugin,
  });
  writeJson(join(path, "package.json"), { version: release.version, engines: { node: ">=20" }, ...pkg });
  writeFileSync(join(path, "dist", "index.js"), "export function activate() { return {}; }\n");
  writeFileSync(join(path, "ui", "index.html"), "<p>hot update</p>\n");
  return path;
}

const packArgs = (plugin, pem, out, target = "any") =>
  ["pack", "--plugin-dir", plugin, "--target", target, "--key", pem, "--commit-sha", sourceCommit, "--out", out];

function tarFiles(archive) {
  assert.equal(archive.readUInt32LE(4), 0);
  const tar = gunzipSync(archive);
  const entries = new Map();
  for (let offset = 0; tar[offset];) {
    const field = (start, length) => tar.subarray(offset + start, offset + start + length).toString().split("\0")[0];
    assert.equal(field(257, 6), "ustar");
    assert.equal(Number.parseInt(field(136, 12), 8), 0);
    const prefix = field(345, 155);
    const name = (prefix ? prefix + "/" : "") + field(0, 100);
    const mode = Number.parseInt(field(100, 8), 8);
    const size = Number.parseInt(field(124, 12), 8);
    entries.set(name, { mode, bytes: tar.subarray(offset + 512, offset + 512 + size) });
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return entries;
}

test("fixed ai-law-contracts Ed25519 vectors", async t => {
  const tag = "plugin-hot-hikoo.gate-of-ai-v0.1.13-12121212";
  const manifest = {
    schemaVersion: 1, channel: "stable", revision: 7, generatedAt: "2026-12-29T11:22:33.000Z", repo: REPO,
    entries: [{
      ...release, signature: releaseSignature, commitSha: sourceCommit, sizeBytes: 4096, minAppVersion: "0.1.12",
      downloadUrl: `https://github.com/${REPO}/releases/download/${tag}/hikoo.gate-of-ai-0.1.13-any.tar.gz`,
      releaseTag: tag, publishedAt: time,
    }],
    withdrawn: [{ pluginId: "hikoo.market", version: "0.1.0", action: "stop-push", reason: "撤回", withdrawnAt: "2026-12-29T11:20:00Z" }],
  };
  const statement = ["hikoo-plugin-hot-update-manifest-v1", "stable", "7", manifestDigest, ""].join("\n");
  assert.equal(releaseStatement(release), releaseVector);
  assert.equal(signStatement(releaseVector, key), releaseSignature);
  assert.equal(manifestStatement(manifest), statement);
  assert.equal(signManifest(manifest, key).signature, manifestSignature);
  assert.equal(payloadSha256({ ...manifest, signature: manifestSignature }), manifestDigest);
  assert.equal(canonicalJson({ entries: [{ "2": 2, "10": 10, "𐀀": 3, "Ａ": 4, a: [null, false] }] }),
    '{"entries":[{"10":10,"2":2,"a":[null,false],"Ａ":4,"𐀀":3}]}');

  const contractsDist = process.env.HIKOO_HOT_UPDATE_CONTRACTS_DIST;
  if (contractsDist) {
    const contract = await import(pathToFileURL(join(contractsDist, "plugin.js")));
    const hotUpdate = await import(pathToFileURL(join(contractsDist, "plugin-hot-update.js")));
    assert.equal(contract.releaseStatement(release), releaseVector);
    assert.deepEqual(hotUpdate.hotUpdateManifestStatement(manifest), { statement, payloadSha256: manifestDigest });
    const signed = signManifest(manifest, key);
    assert.deepEqual(hotUpdate.validateOfficialPluginHotUpdateManifest(signed), signed);
    assert(verify(null, Buffer.from(contract.releaseStatement(release)), publicKey, Buffer.from(releaseSignature, "base64")));
    assert(verify(null, Buffer.from(hotUpdate.hotUpdateManifestStatement(signed).statement), publicKey, Buffer.from(signed.signature, "base64")));
    t.diagnostic("ai-law-contracts releaseStatement and manifest statement match byte-for-byte");
  }
});

test("pack writes portable deterministic assets and a verifiable signature", async t => {
  const { dir, pem } = workspace(t);
  const source = fakePlugin(dir, { minCoreVersion: "0.1.12", maxAppVersion: "0.2.0" });
  const longDir = "中".repeat(25);
  mkdirSync(join(source, "ui", longDir, longDir), { recursive: true });
  const longPath = `ui/${longDir}/${longDir}/icon.png`;
  writeFileSync(join(source, longPath), "image");
  mkdirSync(join(source, "dist", "node_modules"));
  writeFileSync(join(source, "dist", "node_modules", "ignored.js"), "ignored");
  writeFileSync(join(source, "LICENSE"), "test");
  const first = await run(...packArgs(source, pem, join(dir, "first")));
  utimesSync(join(source, "dist", "index.js"), new Date(), new Date());
  chmodSync(join(source, "dist", "index.js"), 0o600);
  const second = await run(...packArgs(source, pem, join(dir, "second")));
  assert.equal(first.minAppVersion, "0.1.12");
  assert.equal(first.maxAppVersion, "0.2.0");
  for (const suffix of ["", ".sha256", ".signature.json"]) {
    assert.deepEqual(readFileSync(first.archive + suffix), readFileSync(second.archive + suffix));
  }
  assert.deepEqual(await run(...packArgs(source, pem, join(dir, "first"))), first);
  const archive = readFileSync(first.archive);
  assert.equal(digest(archive), first.sha256);
  assert.equal(readFileSync(first.archive + ".sha256", "utf8"), `${first.sha256}  ${basename(first.archive)}\n`);
  const entries = tarFiles(archive);
  assert.deepEqual([...entries.keys()], ["LICENSE", "dist", "dist/index.js", "package.json", "plugin.json",
    "ui", "ui/index.html", "ui/" + longDir, `ui/${longDir}/${longDir}`, longPath]);
  assert.deepEqual(JSON.parse(entries.get("package.json").bytes), { type: "module", engines: { node: ">=20" } });
  assert.equal(entries.get("dist").mode, 0o755);
  assert.equal(entries.get("dist/index.js").mode, 0o644);
  const statement = readJson(first.archive + ".signature.json");
  assert(verify(null, Buffer.from(releaseStatement(statement)), publicKey, Buffer.from(statement.signature, "base64")));
});

test("pack refuses built-ins, unsupported targets and helper remnants", async t => {
  const { dir, pem } = workspace(t);
  const out = join(dir, "packs");
  const plugin = fakePlugin(dir);
  const manifest = readJson(join(plugin, "plugin.json"));
  for (const id of ["vortex.core", "vortex.chase", "vortex.other", "third.party"]) {
    writeJson(join(plugin, "plugin.json"), { ...manifest, id });
    await reject(t, /not hot-updatable/, ...packArgs(plugin, pem, out));
  }
  writeJson(join(plugin, "plugin.json"), { ...manifest, version: "0.01.13" });
  await reject(t, /Invalid version/, ...packArgs(plugin, pem, out));
  writeJson(join(plugin, "plugin.json"), { ...manifest, platforms: ["darwin-arm64", "linux-x64"] });
  writeJson(join(plugin, "package.json"), { version: release.version, hikooPack: { binaries: [{ out: "dist/helper" }] } });
  await reject(t, /target "any" is forbidden/, ...packArgs(plugin, pem, out));
  await reject(t, /incompatible with plugin.platforms/, ...packArgs(plugin, pem, out, "win32-x64"));
  const platformArgs = packArgs(plugin, pem, out, "linux-x64");
  await reject(t, /Missing helper in archive/, ...platformArgs);
  const helper = join(plugin, "dist", "helper");
  writeFileSync(helper, "#!/bin/sh\n");
  await reject(t, /Helper is not executable/, ...platformArgs);
  chmodSync(helper, 0o755);
  const packed = await run(...platformArgs);
  assert.equal(tarFiles(readFileSync(packed.archive)).get("dist/helper").mode, 0o755);
  await reject(t, /codesign --verify --strict failed/, ...packArgs(plugin, pem, out, "darwin-arm64"), "--verify-codesign");
});

function loopback(t) {
  const state = { files: new Map(), commits: 0, webhookCalls: 0, readbacks: [], secret: "loopback-test-only" };
  const repo = "/repos/" + REPO;
  const server = createServer(async (req, res) => {
    const send = (body, status = 200, headers = {}) => {
      res.writeHead(status, { "Content-Type": "application/json", ...headers });
      res.end(Buffer.isBuffer(body) ? body : JSON.stringify(body));
    };
    const url = new URL(req.url, "http://127.0.0.1");
    const path = url.pathname;
    const text = async () => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      return Buffer.concat(chunks);
    };
    try {
      if (path.startsWith(repo)) assert.equal(req.headers.authorization, undefined);
      if (path.startsWith(repo + "/releases/tags/")) return send(state.release);
      if (path === repo) return send({ default_branch: "main" });
      if (path === repo + "/git/ref/heads/main") return send({ object: { sha: sourceCommit } });
      if (path === repo + "/git/ref/heads/plugin-hot-update-live") {
        return state.head ? send({ object: { sha: state.head } }) : send({}, 404);
      }
      if (path === repo + "/git/refs" && req.method === "POST") {
        assert.deepEqual(JSON.parse(await text()), { ref: "refs/heads/plugin-hot-update-live", sha: sourceCommit });
        state.head = sourceCommit;
        return send({ object: { sha: state.head } }, 201);
      }
      if (path.startsWith(repo + "/contents/")) {
        const name = path.slice((repo + "/contents/").length);
        const current = state.files.get(name);
        if (req.method === "PUT") {
          const body = JSON.parse(await text());
          assert.equal(body.branch, "plugin-hot-update-live");
          assert.equal(body.sha, current?.sha);
          state.head = String(++state.commits).padStart(40, "0");
          state.files.set(name, { type: "file", sha: state.head, encoding: "base64", content: body.content });
          return send({ commit: { sha: state.head } });
        }
        assert.equal(url.searchParams.get("ref"), state.head);
        return current ? send(current) : send({}, 404);
      }
      if (path === "/webhook" && req.method === "POST") {
        state.webhookCalls++;
        const bytes = await text();
        const signature = "sha256=" + createHmac("sha256", state.secret).update(bytes).digest("hex");
        assert.equal(req.headers["content-type"], "application/json");
        if (req.headers["x-market-signature"] !== signature) return send({}, 401);
        if (state.webhookStatus) return send({}, state.webhookStatus);
        const payload = JSON.parse(bytes);
        const name = `plugins-hot-update-${payload.channel}.json`;
        assert.equal(payload.repo, REPO);
        assert.equal(payload.manifest_url, `https://raw.githubusercontent.com/${REPO}/${state.head}/${name}`);
        const pending = Buffer.from(state.files.get(name).content, "base64");
        const manifest = verifyManifest(JSON.parse(pending), publicKey, true);
        assert.equal(payload.revision, manifest.revision);
        assert.equal(payload.payload_sha256, payloadSha256(manifest));
        assert.equal(payload.manifest_sha256, digest(pending));
        assert.equal(payload.generated_at, manifest.generatedAt);
        state.served = pending;
        return send({ revision: state.ackRevision ?? payload.revision });
      }
      if (path === "/api/releases/plugins/hot-update" || path === "/releases/plugins-hot-update-stable.json") {
        assert.equal(req.headers["cache-control"], "no-cache");
        assert.equal(req.headers.accept, "application/json");
        state.readbacks.push(path);
        if (state.fallback && path.startsWith("/api/")) return send({}, 404);
        return send(state.served, 200, { "Cache-Control": "public, max-age=0, s-maxage=5, must-revalidate" });
      }
      return send({}, 404);
    } catch (error) {
      t.diagnostic(error.stack);
      send({}, 500);
    }
  });
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  server.listen(Number(process.env.HOT_UPDATE_TEST_PORT ?? 0), "127.0.0.1");
  return once(server, "listening").then(() => ({ state, origin: `http://127.0.0.1:${server.address().port}` }));
}

test("loopback immutable assets, signed manifest, withdrawal, webhook and no-cache readback", async t => {
  const { dir, pem, pub } = workspace(t);
  const { state, origin } = await loopback(t);
  const source = fakePlugin(dir);
  const out = join(dir, "packs");
  const packed = await run(...packArgs(source, pem, out));
  const archive = readFileSync(packed.archive);
  const receipts = join(dir, "receipts.json");
  const first = join(dir, "first.json");
  const second = join(dir, "second.json");
  const publishAssets = ["publish-assets", "--pack-dir", out, "--receipts", receipts, "--public-key", pub, "--api-base", origin, "--live"];
  const build = ["build-manifest", "--channel", "stable", "--key", pem, "--allow-loopback-http", "--download-base", origin + "/assets"];
  const tag = "plugin-hot-hikoo.gate-of-ai-v0.1.13-12121212";
  const valid = {
    id: 45, draft: false, immutable: true, tag_name: tag, published_at: time,
    assets: ["", ".sha256", ".signature.json"].map((suffix, i) => {
      const path = packed.archive + suffix;
      const bytes = readFileSync(path);
      return { id: i + 1, name: basename(path), state: "uploaded", size: bytes.length, digest: "sha256:" + digest(bytes) };
    }),
  };
  for (const [change, expected] of [
    [{ draft: true }, /is draft/],
    [{ immutable: false }, /immutable=false/],
    [{ assets: [{ ...valid.assets[0], digest: "sha256:" + "00".repeat(32) }, ...valid.assets.slice(1)] }, /asset digest mismatch/],
    [{ assets: [{ ...valid.assets[0], size: 1 }, ...valid.assets.slice(1)] }, /asset size mismatch/],
  ]) {
    state.release = { ...valid, ...change };
    await reject(t, expected, ...publishAssets);
    assert.equal(existsSync(receipts), false);
  }
  await reject(t, /Repository must be hikoohq\/market-of-ai/, ...publishAssets, "--repo", "hikoohq/hikoo");
  writeFileSync(packed.archive, Buffer.concat([archive, Buffer.from("changed")]));
  await reject(t, /Archive digest or size mismatch/, ...publishAssets);
  writeFileSync(packed.archive, archive);
  const sidecar = packed.archive + ".signature.json";
  const metadata = packed.archive + ".pack.json";
  const signature = readFileSync(sidecar);
  const record = readFileSync(metadata);
  writeJson(sidecar, { ...JSON.parse(signature), signature: Buffer.alloc(64).toString("base64") });
  writeJson(metadata, { ...JSON.parse(record), signature: Buffer.alloc(64).toString("base64") });
  await reject(t, /Invalid release signature/, ...publishAssets);
  writeFileSync(sidecar, signature);
  writeFileSync(metadata, record);
  state.release = valid;
  const verified = await run(...publishAssets);
  assert.equal(verified.verified, 1);
  assert.equal((await run(...publishAssets)).totalReceipts, 1);
  assert.equal(state.commits, 1);
  state.release = { ...valid, id: valid.id + 1 };
  await reject(t, /Conflicting immutable Release receipt/, ...publishAssets);
  state.release = valid;

  const built = await run(...build, "--live", "--api-base", origin, "--out", first);
  assert.equal(built.revision, 1);
  assert.equal(readJson(first).entries[0].downloadUrl, origin + "/assets/" + basename(packed.archive));
  const publish = ["publish-manifest", "--public-key", pub, "--webhook-url", origin + "/webhook",
    "--verify-origin", origin, "--allow-loopback-http", "--api-base", origin];
  const readback = ["verify-origin", "--origin", origin, "--channel", "stable", "--public-key", pub, "--allow-loopback-http"];
  assert.equal((await run(...publish, "--manifest", first, "--webhook-secret", state.secret)).revision, 1);
  t.diagnostic(`pack sha256=${packed.sha256}, immutable receipt=${verified.verified}, manifest revision=1, origin revision=1`);

  const withdraw = ["withdraw", "--key", pem, "--allow-loopback-http", "--plugin-id", packed.pluginId, "--version", packed.version];
  const withdrawn = await run(...withdraw, "--manifest", first, "--sha256", packed.sha256, "--action", "rollback",
    "--rollback-to-version", "0.1.12", "--reason", "fixture rollback", "--out", second);
  assert.equal(withdrawn.revision, 2);
  assert(withdrawn.elapsedMs < 1_000, `Withdrawal took ${withdrawn.elapsedMs} ms`);
  assert.deepEqual(readJson(second).entries, []);
  t.diagnostic(`withdraw revision=2, entries=0, elapsedMs=${withdrawn.elapsedMs.toFixed(2)}`);
  await reject(t, /Origin revision 1 is below expected revision 2/, ...readback, "--expected-revision", "2");

  state.webhookStatus = 503;
  await reject(t, /Webhook failed: HTTP 503/, ...publish, "--manifest", second, "--webhook-secret", state.secret);
  assert.equal(state.commits, 3);
  assert.equal(JSON.parse(state.served).revision, 1);
  state.webhookStatus = undefined;
  await reject(t, /Webhook failed: HTTP 401/, ...publish, "--manifest", second, "--webhook-secret", "bad",
    "--skip-git-push");
  state.ackRevision = 1;
  await reject(t, /Webhook revision 1 is below expected revision 2/, ...publish, "--manifest", second, "--webhook-secret", state.secret);
  state.ackRevision = undefined;
  state.fallback = true;
  const read = await run(...publish, "--manifest", second, "--webhook-secret", state.secret);
  assert.equal(read.revision, 2);
  assert.equal(state.commits, 3);
  assert.deepEqual(state.readbacks.slice(-2), ["/api/releases/plugins/hot-update", "/releases/plugins-hot-update-stable.json"]);
  t.diagnostic(`retry reused live commit ${read.commit} and read back revision=2 via no-cache static fallback`);
  const webhookCalls = state.webhookCalls;
  await reject(t, /older than live revision 2/, ...publish, "--manifest", first, "--webhook-secret", state.secret);
  assert.equal(state.webhookCalls, webhookCalls);
  const good = state.served;
  state.served = Buffer.from(JSON.stringify({ ...JSON.parse(good), signature: Buffer.alloc(64).toString("base64") }));
  await reject(t, /Invalid manifest signature/, ...readback, "--expected-revision", "2");

  const conflict = join(dir, "conflict.json");
  const conflicting = signManifest({ ...readJson(second), generatedAt: time }, key, true);
  writeJson(conflict, conflicting);
  await reject(t, /Conflicting manifest payload at revision 2/, ...publish, "--manifest", conflict, "--webhook-secret", state.secret);
  const revised = await run(...withdraw, "--manifest", second, "--reason", "updated reason", "--out", second);
  assert.equal(revised.withdrawnCount, 1);
  assert.equal(readJson(second).withdrawn[0].reason, "updated reason");
  await run(...withdraw, "--manifest", second, "--plugin-id", "hikoo.market", "--reason", "independent withdrawal", "--out", second);
  assert.equal(readJson(second).withdrawn.length, 2);
  const rebuilt = join(dir, "rebuilt.json");
  await run(...build, "--receipts", receipts, "--prev", second, "--out", rebuilt);
  assert.deepEqual(readJson(rebuilt).entries, []);
  assert.equal(readJson(rebuilt).withdrawn.length, 2);
  assert.equal(readJson(rebuilt).revision, 5);
  await reject(t, /not hot-updatable/, ...withdraw, "--manifest", second, "--plugin-id", "vortex.core", "--reason", "built-in", "--out", rebuilt);
});
