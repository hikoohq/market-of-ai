import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, createHmac, createPrivateKey, createPublicKey, verify } from "node:crypto";
import { once } from "node:events";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, join, relative, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { gunzipSync } from "node:zlib";
import {
  assetName, canonicalJson, hotUpdateChannelForVersion, isHotUpdatableOfficialPluginId, manifestStatement, payloadSha256,
  RECEIPTS_PATH, releaseTag, releaseStatement, REPO, signManifest, signStatement, verifyManifest,
} from "./plugin-hot-update/contract.mjs";

const cli = fileURLToPath(new URL("./plugin-hot-update.mjs", import.meta.url));
const exec = promisify(execFile);
const sourceCommit = "12".repeat(20);
const seed = "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60"; // RFC 8032 test seed.
const key = createPrivateKey({ key: Buffer.from("302e020100300506032b657004220420" + seed, "hex"), format: "der", type: "pkcs8" });
const publicKey = createPublicKey(key);
const release = { pluginId: "hikoo.gate-of-ai", version: "0.1.12-rc.1", target: "any", sha256: "ab".repeat(32) };
const releaseVector = '{"pluginId":"hikoo.gate-of-ai","version":"0.1.12-rc.1","target":"any","sha256":"abababababababababababababababababababababababababababababababab"}';
const releaseSignature = "9I6VTyj/pTlZzZ/kzdF0RIfbPgLmupHKlKONTBEW2Rxs3svr5QT7V8etqf/+kDCLEeYUj+5XwKtECaiWcGhbCg==";
const manifestDigest = "6df287d5f8259245f2adb071604615ee09912d15f3fb34ba5add825bc1aeed9c";
const manifestSignature = "ad20RN2hHav3g/nP+Ohzc9KFFF8N6c76PiIJGY6v3LLGNtWVy2Tol392ONZFiAk4G5SAa3ZPC0Llcit8tG3MCQ==";
const time = "2026-12-29T11:00:00Z";
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const readJson = file => JSON.parse(readFileSync(file));
const writeJson = (file, value) => writeFileSync(file, JSON.stringify(value));
const idCases = new Map([
  ...["hikoo.x", "vortex.adapter.x", "vortex.other", "vortex", "hikoo", "hikoo." + "x".repeat(122)].map(id => [id, true]),
  ...["vortex.core", "vortex.chase", "third.party", "Hikoo.x", "", "hikoo.x\n", "hikoo." + "x".repeat(123)].map(id => [id, false]),
]);
const versionCases = new Map([
  ["0.1.12-rc.1", "stable"], ["0.1.12-alpha.1", "beta"], ["0.1.12-beta.1", "beta"], ["0.1.12-rc.1.0a", "stable"],
  ...["0.1.12", "0.01.12-rc.1", "0.1.12-rc", "0.1.12-rc.01", "0.1.12-beta.1.00", "0.1.12-rc.1+build",
    "0.1.12-preview.1", "0.1.12-rc.1\n"].map(version => [version, undefined]),
]);

function releaseEntry(fields = {}) {
  const row = { ...release, commitSha: sourceCommit, sizeBytes: 4096, ...fields };
  const tag = releaseTag(row);
  return {
    ...row,
    releaseTag: tag, publishedAt: time,
    downloadUrl: `https://github.com/${REPO}/releases/download/${tag}/${assetName(row)}`,
    signature: signStatement(releaseStatement(row), key),
  };
}

const receipt = fields => ({
  ...releaseEntry(fields), repo: REPO, release_id: 17, release_immutable: true, asset_id: 1,
});
const ledger = (...receipts) => ({ schema_version: "1.0", repo: REPO, receipts });

function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), "plugin-hot-update-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pem = join(dir, "test-private.pem");
  const pub = join(dir, "test-public.pem");
  writeFileSync(pem, key.export({ format: "pem", type: "pkcs8" }), { mode: 0o600 });
  writeFileSync(pub, publicKey.export({ format: "pem", type: "spki" }));
  return { dir, pem, pub };
}

async function runWithEnv(env, ...args) {
  const { stdout } = await exec(process.execPath, [cli, ...args], { env });
  return JSON.parse(stdout);
}

const run = (...args) => runWithEnv(process.env, ...args);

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
  writeFileSync(join(path, "dist", "index.js"),
    "export const manifest = " + JSON.stringify(readJson(join(path, "plugin.json"))) +
    ";\nexport function activate() { return { methods: {} }; }\nexport default { manifest, activate };\n");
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
    assert.equal(field(263, 2), "00");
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

test("fixed Ed25519 vectors and ai-law-contracts distribution interoperability", async t => {
  const manifest = {
    schemaVersion: 1, channel: "stable", revision: 7, generatedAt: "2026-12-29T11:22:33.000Z", repo: REPO,
    entries: [releaseEntry()],
    withdrawn: [{ pluginId: "hikoo.market", version: "0.1.12-rc.0", action: "stop-push", reason: "撤回", withdrawnAt: "2026-12-29T11:20:00Z" }],
  };
  const statement = ["hikoo-plugin-hot-update-manifest-v1", "stable", "7", manifestDigest, ""].join("\n");
  assert.equal(releaseStatement(release), releaseVector);
  assert.equal(signStatement(releaseVector, key), releaseSignature);
  assert.equal(manifestStatement(manifest), statement);
  assert.equal(signManifest(manifest, key).signature, manifestSignature);
  assert.equal(payloadSha256({ ...manifest, signature: manifestSignature }), manifestDigest);
  assert.equal(canonicalJson({ entries: [{ "2": 2, "10": 10, "𐀀": 3, "Ａ": 4, a: [null, false] }] }),
    '{"entries":[{"10":10,"2":2,"a":[null,false],"Ａ":4,"𐀀":3}]}');

  const beta = {
    ...manifest, channel: "beta", withdrawn: [],
    entries: [releaseEntry({ version: "0.1.12-alpha.1" }), releaseEntry({ pluginId: "hikoo.market", version: "0.1.12-beta.1" })],
  };
  const rollback = { ...manifest.withdrawn[0], pluginId: release.pluginId, version: release.version, action: "rollback" };
  const withdrawal = {
    ...manifest, revision: 8, entries: [{
      ...releaseEntry({ pluginId: "hikoo.market" }), downloadUrl: "http://127.0.0.1:4321/assets/fixture.tar.gz",
    }],
    withdrawn: [
      { ...rollback, rollbackToVersion: "0.1.11" },
      { ...rollback, target: "any", sha256: release.sha256, rollbackToVersion: "0.1.12-rc.0" },
      { ...rollback, target: "any", sha256: release.sha256, action: "stop-push" },
    ],
  };
  const vectors = [manifest, beta, withdrawal].map(payload => signManifest(payload, key, true));
  for (const signed of vectors) {
    assert.deepEqual(verifyManifest(signed, publicKey, true), signed);
    for (const row of signed.entries) {
      assert(verify(null, Buffer.from(releaseStatement(row)), publicKey, Buffer.from(row.signature, "base64")));
    }
  }
  for (const [id, expected] of idCases) assert.equal(isHotUpdatableOfficialPluginId(id), expected, id);
  for (const [version, expected] of versionCases) assert.equal(hotUpdateChannelForVersion(version), expected, version);

  const invalid = [
    [{ ...manifest, entries: [releaseEntry({ version: "0.1.12" })] }, /Invalid version/],
    [{ ...manifest, entries: beta.entries }, /does not belong to stable/],
    [{ ...beta, entries: manifest.entries }, /does not belong to beta/],
    [{ ...withdrawal, withdrawn: [{ ...rollback, version: "0.1.12" }] }, /Invalid version/],
    [{ ...withdrawal, withdrawn: [{ ...rollback, rollbackToVersion: "0.1.011" }] }, /Invalid rollbackToVersion/],
    [{ ...withdrawal, entries: [{ ...withdrawal.entries[0], downloadUrl: "http://localhost:4321/assets/fixture.tar.gz" }] }, /requires HTTPS/],
  ];
  for (const [payload, error] of invalid) assert.throws(() => signManifest(payload, key, true), error);

  const contractsDist = process.env.HIKOO_HOT_UPDATE_CONTRACTS_DIST;
  if (contractsDist === undefined) {
    t.diagnostic("Local vectors verified. Set HIKOO_HOT_UPDATE_CONTRACTS_DIST for cross-repository verification.");
    return;
  }
  try {
    const contract = await import(pathToFileURL(resolve(contractsDist, "plugin.js")));
    const hotUpdate = await import(pathToFileURL(resolve(contractsDist, "plugin-hot-update.js")));
    assert.equal(typeof contract.releaseStatement, "function", "releaseStatement export");
    assert.equal(typeof hotUpdate.hotUpdateChannelForVersion, "function", "hotUpdateChannelForVersion export");
    assert.equal(typeof hotUpdate.hotUpdateManifestStatement, "function", "hotUpdateManifestStatement export");
    assert.equal(contract.releaseStatement(release), releaseVector);
    assert.deepEqual(hotUpdate.hotUpdateManifestStatement(manifest), { statement, payloadSha256: manifestDigest });
    for (const [id, expected] of idCases) assert.equal(contract.isHotUpdatableOfficialPluginId(id), expected, id);
    for (const [version, expected] of versionCases) assert.equal(hotUpdate.hotUpdateChannelForVersion(version), expected, version);
    for (const signed of vectors) {
      const validated = hotUpdate.validateOfficialPluginHotUpdateManifest(signed, { allowLoopbackHttp: true });
      assert.deepEqual(validated, signed);
      const shared = Buffer.from(hotUpdate.hotUpdateManifestStatement(validated).statement);
      assert.deepEqual(shared, Buffer.from(manifestStatement(signed)));
      assert(verify(null, shared, publicKey, Buffer.from(signed.signature, "base64")));
      assert.deepEqual(verifyManifest({ ...signed, signature: signStatement(shared, key) }, publicKey, true), signed);
      for (const row of validated.entries) {
        const sharedRelease = Buffer.from(contract.releaseStatement(row));
        assert.deepEqual(sharedRelease, Buffer.from(releaseStatement(row)));
        assert(verify(null, sharedRelease, publicKey, Buffer.from(row.signature, "base64")));
      }
      t.diagnostic(`ai-law-contracts ${signed.channel} r${signed.revision}: format, manifestStatement and releaseStatement verified (${signed.entries.map(row => row.version).join(", ")}; withdrawals=${signed.withdrawn.length})`);
    }
    for (const [payload] of invalid) {
      const signed = { ...payload, signature: signStatement(manifestStatement(payload), key) };
      assert.throws(() => hotUpdate.validateOfficialPluginHotUpdateManifest(signed, { allowLoopbackHttp: true }));
    }
  } catch (error) {
    throw new Error(`contracts dist stale — rebuilt dist required: ${error.message}`, { cause: error });
  }
});

test("pack writes portable deterministic assets and a verifiable signature", async t => {
  const { dir, pem } = workspace(t);
  const source = fakePlugin(dir);
  const longDir = "中".repeat(25);
  mkdirSync(join(source, "ui", longDir, longDir), { recursive: true });
  const longPath = `ui/${longDir}/${longDir}/icon.png`;
  writeFileSync(join(source, longPath), "image");
  mkdirSync(join(source, "dist", "node_modules"));
  writeFileSync(join(source, "dist", "node_modules", "ignored.js"), "ignored");
  writeFileSync(join(source, "LICENSE"), "test");
  writeFileSync(join(source, "NOTICE"), "notice");
  writeFileSync(join(source, "THIRD_PARTY_NOTICES.txt"), "third-party notices");
  const first = await run(...packArgs(source, pem, join(dir, "first")));
  utimesSync(join(source, "dist", "index.js"), new Date(), new Date());
  chmodSync(join(source, "dist", "index.js"), 0o600);
  const second = await run(...packArgs(source, pem, join(dir, "second")));
  assert.equal(first.version, "0.1.12-rc.1");
  for (const suffix of ["", ".sha256", ".signature.json"]) {
    assert.deepEqual(readFileSync(first.archive + suffix), readFileSync(second.archive + suffix));
  }
  assert.deepEqual(await run(...packArgs(source, pem, join(dir, "first"))), first);
  const archive = readFileSync(first.archive);
  assert.equal(digest(archive), first.sha256);
  assert.equal(readFileSync(first.archive + ".sha256", "utf8"), `${first.sha256}  ${basename(first.archive)}\n`);
  const entries = tarFiles(archive);
  assert.deepEqual([...entries.keys()], ["LICENSE", "NOTICE", "THIRD_PARTY_NOTICES.txt", "dist", "dist/index.js", "package.json", "plugin.json",
    "ui", "ui/index.html", "ui/" + longDir, `ui/${longDir}/${longDir}`, longPath]);
  assert.equal(entries.get("NOTICE").bytes.toString(), "notice");
  assert.equal(entries.get("THIRD_PARTY_NOTICES.txt").bytes.toString(), "third-party notices");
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
  for (const id of ["vortex.core", "vortex.chase", "third.party"]) {
    writeJson(join(plugin, "plugin.json"), { ...manifest, id });
    await reject(t, /not hot-updatable/, ...packArgs(plugin, pem, out));
  }
  writeJson(join(plugin, "plugin.json"), { ...manifest, id: "vortex.other" });
  assert.equal((await run(...packArgs(plugin, pem, out))).pluginId, "vortex.other");
  writeJson(join(plugin, "plugin.json"), { ...manifest, version: "0.01.13" });
  await reject(t, /Invalid version/, ...packArgs(plugin, pem, out));
  writeJson(join(plugin, "package.json"), { version: "0.1.12" });
  writeJson(join(plugin, "plugin.json"), { ...manifest, version: "0.1.12" });
  await reject(t, /Hot updates only accept -alpha\.\*, -beta\.\* or -rc\.\*/, ...packArgs(plugin, pem, out));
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

  // The bundled macOS helper must remain platform-specific even when undeclared.
  writeJson(join(plugin, "plugin.json"), { ...manifest, platforms: ["any"] });
  writeJson(join(plugin, "package.json"), { version: release.version });
  const axHelper = join(plugin, "dist", "hikoo-ax-helper");
  writeFileSync(axHelper, readFileSync(helper), { mode: 0o755 });
  for (const target of ["linux-x64", "win32-x64", "any"]) {
    await reject(t, /hikoo-ax-helper requires a Darwin target/, ...packArgs(plugin, pem, out, target));
  }
});

test("build-manifest separates prereleases and uses only explicit history", async t => {
  const { dir, pem } = workspace(t);
  const receipts = join(dir, "receipts.json");
  const first = join(dir, "first.json");
  const next = join(dir, "next.json");
  const build = ["build-manifest", "--key", pem, "--receipts", receipts];
  const rows = [
    receipt({ version: "0.1.12-rc.2" }), receipt({ version: "0.1.12-rc.10" }),
    receipt({ version: "0.1.12-alpha.1" }), receipt({ version: "0.1.12-beta.1" }),
    receipt({ version: "0.1.12-alpha.1", pluginId: "hikoo.market" }),
  ];
  writeJson(receipts, ledger(...rows));
  writeFileSync(first, "");
  assert.equal((await run(...build, "--channel", "stable", "--out", first)).revision, 1);
  assert.deepEqual(readJson(first).entries.map(row => row.version), ["0.1.12-rc.10"]);
  assert.equal((await run(...build, "--channel", "stable", "--out", first)).revision, 1);
  assert.equal((await run(...build, "--channel", "stable", "--out", next,
    "--prev", first, "--prev", relative(process.cwd(), first))).revision, 2);
  await run(...build, "--channel", "beta", "--out", next);
  assert.deepEqual(readJson(next).entries.map(row => row.version), ["0.1.12-beta.1", "0.1.12-alpha.1"]);

  for (const version of ["0.1.12", "0.1.12-rc.1+build", "0.1.12-rc.01"]) {
    writeJson(receipts, ledger(...rows, receipt({ version })));
    await reject(t, /Invalid version/, ...build, "--channel", "stable", "--out", next);
  }
  assert.equal(readJson(next).channel, "beta");
});

test("withdrawal history keeps each digest and action across successive rebuilds", async t => {
  const { dir, pem } = workspace(t);
  const receipts = join(dir, "receipts.json");
  const a = receipt({ version: "0.1.12-rc.1" });
  const b = receipt({ version: "0.1.12-rc.2" });
  writeJson(receipts, ledger(a, b));
  const revision = number => join(dir, `revision-${number}.json`);
  const build = ["build-manifest", "--channel", "stable", "--key", pem, "--receipts", receipts];
  const withdraw = ["withdraw", "--channel", "stable", "--key", pem, "--plugin-id", b.pluginId, "--reason", "fixture"];
  const rollbackB = ["--version", b.version, "--action", "rollback", "--rollback-to-version", a.version];
  await run(...build, "--out", revision(1));
  assert.deepEqual(readJson(revision(1)).entries.map(row => row.version), [b.version]);
  await run(...withdraw, ...rollbackB, "--sha256", b.sha256, "--manifest", revision(1), "--out", revision(2));
  await run(...build, "--prev", revision(2), "--out", revision(3));
  assert.deepEqual(readJson(revision(3)).entries.map(row => row.version), [a.version]);
  await run(...withdraw, "--version", a.version, "--action", "rollback", "--rollback-to-version", "0.1.11",
    "--sha256", a.sha256, "--manifest", revision(3), "--out", revision(4));
  await run(...build, "--prev", revision(4), "--out", revision(5));
  assert.deepEqual(readJson(revision(5)).entries, []);
  assert.deepEqual(readJson(revision(5)).withdrawn.map(row => row.version), [a.version, b.version]);
  await run(...withdraw, "--version", b.version, "--action", "stop-push", "--sha256", b.sha256,
    "--manifest", revision(5), "--out", revision(6));
  const otherDigest = "cd".repeat(32);
  await run(...withdraw, ...rollbackB, "--sha256", otherDigest, "--manifest", revision(6), "--out", revision(7));
  assert.deepEqual(readJson(revision(7)).withdrawn.filter(row => row.version === b.version)
    .map(row => [row.sha256, row.action, row.rollbackToVersion]), [
    [b.sha256, "rollback", a.version], [b.sha256, "stop-push", undefined], [otherDigest, "rollback", a.version],
  ]);
  await reject(t, /Cannot change rollbackToVersion/, ...withdraw, ...rollbackB, "--sha256", b.sha256,
    "--rollback-to-version", "0.1.11", "--manifest", revision(7), "--out", revision(8));
  assert.equal(existsSync(revision(8)), false);
  t.diagnostic("B → rollback B → A → rollback A → rebuild: neither A nor B was recommended again.");
});

test("dry-run requires no GitHub, webhook or private credentials", async t => {
  const { dir, pem, pub } = workspace(t);
  const packs = join(dir, "packs");
  await run(...packArgs(fakePlugin(dir), pem, packs));
  const env = {
    ...process.env, PATH: dir, GH_TOKEN: "", GITHUB_TOKEN: "", PLUGIN_HOT_UPDATE_SIGNING_KEY: "", HIKOO_RELEASE_KEY_FILE: "",
    BACKEND_SYNC_WEBHOOK_URL: "", BACKEND_SYNC_WEBHOOK_SECRET: "", MARKET_VERIFY_ORIGIN: "",
    PLUGIN_HOT_UPDATE_PUBLIC_KEY: "unused", HIKOO_RELEASE_PUBLIC_KEY_PEM: "",
  };
  const receipts = join(dir, "receipts.json");
  const assets = await runWithEnv(env, "publish-assets", "--pack-dir", packs, "--live", "--receipts", receipts,
    "--public-key", pub, "--dry-run");
  assert.deepEqual(assets, { repo: REPO, dryRun: true, releases: [{ tag: releaseTag({ ...release, commitSha: sourceCommit }), targets: ["any"] }] });
  assert.equal(existsSync(receipts), false);
  const manifest = join(dir, "manifest.json");
  writeJson(manifest, signManifest({
    schemaVersion: 1, channel: "stable", revision: 1, generatedAt: time, repo: REPO, entries: [releaseEntry()], withdrawn: [],
  }, key));
  const publish = ["publish-manifest", "--manifest", manifest, "--channel", "stable", "--dry-run"];
  const expected = { repo: REPO, ref: "refs/heads/plugin-hot-update-live", channel: "stable", revision: 1, dryRun: true };
  const publicPem = readFileSync(pub, "utf8");
  assert.deepEqual(await runWithEnv({ ...env, PLUGIN_HOT_UPDATE_PUBLIC_KEY: pub }, ...publish), expected);
  assert.deepEqual(await runWithEnv({ ...env, PLUGIN_HOT_UPDATE_PUBLIC_KEY: publicPem, HIKOO_RELEASE_PUBLIC_KEY_PEM: "unused" }, ...publish), expected);
  assert.deepEqual(await runWithEnv({ ...env, PLUGIN_HOT_UPDATE_PUBLIC_KEY: "", HIKOO_RELEASE_PUBLIC_KEY_PEM: publicPem }, ...publish), expected);
  assert.deepEqual(await runWithEnv({ ...env, PLUGIN_HOT_UPDATE_PUBLIC_KEY: "" }, ...publish, "--key", pem), expected);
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
      if (path.startsWith(repo) || path === "/graphql") assert.equal(req.headers.authorization, undefined);
      if (path.startsWith(repo + "/releases/tags/")) {
        const tag = decodeURIComponent(path.slice((repo + "/releases/tags/").length));
        return state.release?.tag_name === tag ? send(state.release) : send({}, 404);
      }
      if (path === "/graphql" && req.method === "POST") {
        const { variables } = JSON.parse(await text());
        const release = state.draft?.tag_name === variables.tag ? { isDraft: true } : null;
        return send({ data: { repository: { release } } });
      }
      if (path === repo + "/immutable-releases") return send({ enabled: state.immutableEnabled });
      if (path === repo + "/git/commits/" + sourceCommit) return send({ sha: sourceCommit });
      if (path === repo + "/releases" && req.method === "POST") {
        const body = JSON.parse(await text());
        assert(state.immutableEnabled && !state.draft);
        assert.deepEqual(body, {
          tag_name: body.tag_name, name: body.tag_name, draft: true, make_latest: "false", body: "Plugin source commit " + sourceCommit,
          target_commitish: sourceCommit,
        });
        state.draft = { tag_name: body.tag_name, id: 45, draft: true, assets: [] };
        return send(state.draft, 201);
      }
      if (path === repo + "/releases/45/assets" && req.method === "POST") {
        assert.equal(req.headers["content-type"], "application/octet-stream");
        const bytes = await text();
        const asset = {
          id: state.draft.assets.length + 1, name: url.searchParams.get("name"), state: "uploaded",
          size: bytes.length, digest: "sha256:" + digest(bytes),
        };
        if (state.uploadFailure) return send({}, state.uploadFailure);
        state.draft.assets.push(asset);
        return send(asset, 201);
      }
      if (path === repo + "/releases/45" && req.method === "PATCH") {
        assert.deepEqual(JSON.parse(await text()), { draft: false, make_latest: "false" });
        assert.equal(state.draft.assets.length, 3);
        state.release = { ...state.draft, draft: false, immutable: true, published_at: time };
        state.draft = undefined;
        return send(state.release);
      }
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
        state.served = state.readbackOverride ?? pending;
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

test("live receipt publication mirrors only the remote ledger and verified Release assets", async t => {
  const { dir, pem, pub } = workspace(t);
  const { state, origin } = await loopback(t);
  const out = join(dir, "packs");
  const packed = await run(...packArgs(fakePlugin(dir), pem, out));
  const receipts = join(dir, "receipts.json");
  const manifest = join(dir, "manifest.json");
  const publish = ["publish-assets", "--live", "--api-base", origin, "--public-key", pub, "--receipts", receipts];
  const build = ["build-manifest", "--live", "--api-base", origin, "--key", pem, "--channel", "stable", "--out", manifest];
  const phantom = receipt({ pluginId: "hikoo.market" });
  const liveBytes = () => Buffer.from(state.files.get(RECEIPTS_PATH).content, "base64");
  const assertMirror = ids => {
    assert.deepEqual(readFileSync(receipts), liveBytes());
    assert.deepEqual(readJson(receipts).receipts.map(row => row.version), ids);
  };

  writeJson(receipts, ledger(phantom));
  await run(...build);
  assert.deepEqual(readJson(manifest).entries, []);
  await reject(t, /Receipt is missing from the live ledger/, ...build, "--receipts", receipts);
  await reject(t, /Immutable Releases must be enabled/, ...publish, "--pack-dir", out);
  state.immutableEnabled = true;
  state.uploadFailure = 502;
  await reject(t, /GitHub POST .*\/assets.* HTTP 502/, ...publish, "--pack-dir", out);
  assert.equal(state.files.has(RECEIPTS_PATH), false);
  assert.deepEqual(readJson(receipts), ledger(phantom));
  await reject(t, /GitHub Release .* is draft/, ...publish, "--pack-dir", out);
  state.draft = undefined;
  state.uploadFailure = undefined;

  const published = await run(...publish, "--pack-dir", out);
  assert.equal(published.verified, 1);
  assert.equal(published.totalReceipts, 1);
  assertMirror([packed.version]);
  assert.equal(state.release.immutable, true);
  assert.equal(state.release.assets.length, 3);
  const valid = readJson(receipts).receipts[0];
  writeJson(receipts, ledger(valid, phantom));
  await reject(t, /Receipt is missing from the live ledger/, ...build, "--receipts", receipts);

  const live = state.files.get(RECEIPTS_PATH);
  state.files.set(RECEIPTS_PATH, { ...live, content: Buffer.from(JSON.stringify(ledger())).toString("base64") });
  const empty = await run(...publish, "--pack-dir", out);
  assert.equal(empty.totalReceipts, 1);
  assertMirror([packed.version]);

  const nextDir = join(dir, "next-packs");
  const next = "0.1.12-rc.2";
  await run(...packArgs(fakePlugin(join(dir, "next"), { version: next }, { version: next }), pem, nextDir));
  writeJson(receipts, ledger(phantom));
  assert.equal((await run(...publish, "--pack-dir", nextDir)).totalReceipts, 2);
  assertMirror([packed.version, next]);
  writeJson(receipts, ledger(valid));
  await run(...build, "--receipts", receipts);
  assert.deepEqual(readJson(manifest).entries.map(row => row.version), [next]);
  t.diagnostic("Missing, empty and populated live ledgers checked. The local signed phantom receipt never became a live row.");
});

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
  const tag = releaseTag(packed);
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
  const publish = ["publish-manifest", "--channel", "stable", "--public-key", pub, "--webhook-url", origin + "/webhook",
    "--verify-origin", origin, "--allow-loopback-http", "--api-base", origin];
  const readback = ["verify-origin", "--origin", origin, "--channel", "stable", "--public-key", pub, "--allow-loopback-http"];
  const withdraw = ["withdraw", "--channel", "stable", "--key", pem, "--allow-loopback-http", "--plugin-id", packed.pluginId, "--version", packed.version];
  const betaManifest = signManifest({
    ...readJson(first), channel: "beta", entries: [releaseEntry({ version: "0.1.12-beta.1" })],
  }, key);
  const wrongChannel = join(dir, "beta.json");
  writeJson(wrongChannel, betaManifest);
  await reject(t, /Invalid channel/, "publish-manifest", "--manifest", wrongChannel, "--public-key", pub, "--dry-run");
  await reject(t, /Invalid channel/, "withdraw", "--manifest", wrongChannel, "--key", pem, "--out", second);
  await reject(t, /Manifest channel mismatch/, ...publish, "--manifest", wrongChannel);
  await reject(t, /Manifest channel mismatch/, ...withdraw, "--manifest", wrongChannel, "--out", second);
  assert.equal(state.commits, 1);
  assert.equal(state.webhookCalls, 0);
  assert.equal(existsSync(second), false);
  await reject(t, /--allow-loopback-http requires a loopback --api-base/, "publish-manifest", "--channel", "stable",
    "--manifest", first, "--public-key", pub, "--allow-loopback-http");
  await reject(t, /--live withdraw requires a loopback --api-base/, ...withdraw, "--live", "--out", second);

  assert.equal((await run(...publish, "--manifest", first, "--webhook-secret", state.secret)).revision, 1);
  t.diagnostic(`pack sha256=${packed.sha256}, immutable receipt=${verified.verified}, manifest revision=1, origin revision=1`);
  const stableFile = state.files.get("plugins-hot-update-stable.json");
  state.files.set("plugins-hot-update-stable.json", { ...stableFile, content: Buffer.from(JSON.stringify(betaManifest)).toString("base64") });
  await reject(t, /Manifest channel mismatch/, ...publish, "--live");
  await reject(t, /Manifest channel mismatch/, ...withdraw, "--live", "--api-base", origin, "--out", second);
  assert.equal(state.commits, 2);
  assert.equal(state.webhookCalls, 1);
  state.files.set("plugins-hot-update-stable.json", stableFile);

  const rollback = ["--sha256", packed.sha256, "--action", "rollback", "--rollback-to-version", "0.1.11"];
  const withdrawn = await run(...withdraw, "--manifest", first, ...rollback, "--reason", "fixture rollback", "--out", second);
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
  await reject(t, /Webhook failed: HTTP 401/, ...publish, "--manifest", second, "--webhook-secret", "bad");
  state.ackRevision = 1;
  await reject(t, /Webhook revision 1 is below expected revision 2/, ...publish, "--manifest", second, "--webhook-secret", state.secret);
  state.ackRevision = undefined;
  state.fallback = true;
  const read = await run(...publish, "--manifest", second, "--webhook-secret", state.secret);
  assert.equal(read.revision, 2);
  assert.equal(state.commits, 3);
  assert.deepEqual(state.readbacks.slice(-2), ["/api/releases/plugins/hot-update", "/releases/plugins-hot-update-stable.json"]);
  t.diagnostic(`retry reused live commit ${read.commit} and read back revision=2 via no-cache static fallback`);
  const secondManifest = readJson(second);
  const following = { ...secondManifest, revision: 3 };
  const notify = [...publish, "--manifest", second, "--webhook-secret", state.secret];
  state.readbackOverride = Buffer.from(JSON.stringify(signManifest(following, key, true)));
  assert.equal((await run(...notify)).revision, 3);
  for (const [changed, error] of [
    [{ withdrawn: [] }, /drops withdrawal history/],
    [{ entries: readJson(first).entries }, /recommends a withdrawn release/],
    [{ withdrawn: [{ ...secondManifest.withdrawn[0], rollbackToVersion: "0.1.10" }] }, /Cannot change rollbackToVersion/],
  ]) {
    const candidate = signManifest({ ...following, ...changed }, key, true);
    state.readbackOverride = Buffer.from(JSON.stringify(candidate));
    await reject(t, error, ...notify);
    const before = state.webhookCalls;
    const rejected = join(dir, "rejected.json");
    writeJson(rejected, candidate);
    await reject(t, error, ...publish, "--manifest", rejected, "--webhook-secret", state.secret);
    assert.equal(state.webhookCalls, before);
    assert.equal(state.commits, 3);
  }
  assert.equal((await run(...readback, "--expected-revision", "3")).revision, 3);
  state.readbackOverride = undefined;
  await run(...notify);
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
  const revised = await run(...withdraw, "--manifest", second, ...rollback, "--reason", "updated reason", "--out", second);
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
