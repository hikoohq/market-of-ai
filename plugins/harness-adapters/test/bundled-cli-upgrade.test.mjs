import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const vortex = new URL("../../../../vortex-of-ai/", import.meta.url);
const packer = fileURLToPath(new URL("packages/ai-tide-core/scripts/pack-release.mjs", vortex));
const { create: tar } = createRequire(new URL("packages/ai-tide-core/package.json", vortex))("tar");
const { releaseStatement } = await import(new URL("packages/ai-law-contracts/dist/plugin.js", vortex));
const { PluginInstaller } = await import(new URL("packages/ai-throne-runtime/dist/installer.js", vortex));
const { ThroneRuntime } = await import(new URL("packages/ai-throne-runtime/dist/runtime.js", vortex));
const run = promisify(execFile);
const readJson = async path => JSON.parse(await readFile(path, "utf8"));
const handover = "adapter.gateway.handoverActive";
const prepareTui = "adapter.tui.prepare";
const cleanupTui = "adapter.tui.cleanup";
const cases = [
  { name: "qoder", previous: "0.1.8", factory: "createQoderAdapter" },
  { name: "qoder-cn", previous: "0.1.8", factory: "createQoderCnAdapter" },
  { name: "trae", previous: "0.1.13", factory: "createTraeAdapter" },
];

function previousManifest(manifest, name, version) {
  const prior = structuredClone(manifest);
  prior.version = version;
  const removed = name === "trae" ? [prepareTui, cleanupTui] : [handover];
  for (const capability of prior.capabilities) {
    capability.methods = capability.methods.filter(method => !removed.includes(method));
  }
  if (name === "trae") {
    const capabilities = prior.adapterInfo.capabilities;
    capabilities.openTui = false;
    capabilities.skills = false;
    delete capabilities.tuiResume;
    delete capabilities.skillInjection;
    delete capabilities.supportedModelProtocols;
  }
  return prior;
}

async function bundledArchive(bundle, manifest, key, candidateArchive) {
  const target = "any";
  const archive = join(bundle, `${manifest.id}-${manifest.version}-${target}.tar.gz`);
  if (candidateArchive) {
    await copyFile(candidateArchive, archive);
  } else {
    const fixture = await mkdtemp(join(bundle, "fixture-"));
    await mkdir(join(fixture, "dist"));
    await writeFile(join(fixture, "plugin.json"), JSON.stringify(manifest));
    await writeFile(join(fixture, "dist", "index.js"),
      `export default { manifest: ${JSON.stringify(manifest)}, activate: () => ({ methods: {} }) };`);
    await tar({ cwd: fixture, file: archive, gzip: true }, ["plugin.json", "dist"]);
  }
  const sha256 = createHash("sha256").update(await readFile(archive)).digest("hex");
  const statement = { pluginId: manifest.id, version: manifest.version, target, sha256 };
  const signature = sign(null, Buffer.from(releaseStatement(statement)), key).toString("base64");
  await writeFile(archive + ".signature.json", JSON.stringify({ ...statement, signature }));
  return sha256;
}

test("restarting with a newer official CLI bundle replaces verified adapters and exposes the new capabilities", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "Hikoo bundled CLI upgrade ")));
  const home = join(root, "home"), privateDir = join(root, "private");
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const official = publicKey.export({ type: "spki", format: "pem" });
  const oldBundle = join(root, "old"), sameVersionBundle = join(root, "same-version"), newBundle = join(root, "new");
  await Promise.all([oldBundle, sameVersionBundle, newBundle].map(path => mkdir(path)));
  let runtime;
  t.after(async () => {
    try { await runtime?.stopAll(); }
    finally { await rm(root, { recursive: true, force: true }); }
  });
  const restart = async () => {
    await runtime?.stopAll();
    runtime = new ThroneRuntime({ rootDir: home });
    const installer = new PluginInstaller(runtime, privateDir, official);
    await installer.load();
    return installer;
  };

  const upgrades = [];
  for (const { name, previous, factory } of cases) {
    const dir = fileURLToPath(new URL(`../${name}/`, import.meta.url));
    const manifest = await readJson(join(dir, "plugin.json"));
    const { stdout } = await run(process.execPath, [packer, "--dir", dir, "--out", join(root, "packed"), "--unsigned"]);
    const candidateArchive = stdout.trim().split(/\r?\n/).at(-1);
    const old = previousManifest(manifest, name, previous);
    const oldDigest = await bundledArchive(oldBundle, old, privateKey);
    const sameVersionDigest = await bundledArchive(sameVersionBundle, { ...manifest, version: previous }, privateKey);
    assert.notEqual(sameVersionDigest, oldDigest);
    const newDigest = await bundledArchive(newBundle, manifest, privateKey, candidateArchive);
    upgrades.push({ name, previous, factory, manifest, old, oldDigest, newDigest });
  }
  const ids = upgrades.map(({ manifest }) => manifest.id).sort();
  let installer = await restart();
  assert.deepEqual((await installer.preinstall(oldBundle)).sort(), ids);
  installer = await restart();

  let inventory = await installer.inventory();
  for (const { manifest, previous, old, oldDigest } of upgrades) {
    const installed = inventory.plugins.find(plugin => plugin.id === manifest.id);
    assert.deepEqual([installed.activeVersion, installed.signatureStatus, installed.activeSha256], [previous, "verified", oldDigest]);
    assert.deepEqual(runtime.getPluginManifest(manifest.id).capabilities, old.capabilities);
  }
  assert.deepEqual(await installer.preinstall(sameVersionBundle), []);
  assert.deepEqual((await installer.preinstall(newBundle)).sort(), ids);
  inventory = await installer.inventory();
  for (const { name, manifest, newDigest } of upgrades) {
    const installed = inventory.plugins.find(plugin => plugin.id === manifest.id);
    assert.deepEqual([installed.activeVersion, installed.signatureStatus, installed.activeSha256],
      [manifest.version, "verified", newDigest]);
    const active = runtime.getPluginManifest(manifest.id);
    const methods = active.capabilities.flatMap(capability => capability.methods ?? []);
    if (name === "trae") {
      assert.ok(methods.includes(prepareTui) && methods.includes(cleanupTui));
      const { detect, launch, openTui, tuiResume, skills, skillInjection, supportedModelProtocols } = active.adapterInfo.capabilities;
      assert.deepEqual([detect, launch, openTui, tuiResume, skills, skillInjection, supportedModelProtocols],
        [false, false, true, true, true, "native-directory", ["openai-chat", "openai-responses", "anthropic-messages"]]);
      const entry = installedEntry(runtime, manifest);
      const { createTraeAdapter } = await import(pathToFileURL(entry).href);
      const adapter = createTraeAdapter();
      assert.deepEqual(await adapter.discover(), []);
      assert.equal((await adapter.probe(process.execPath)).reason, "TRAE_INTERNATIONAL_DISTRIBUTION_UNVERIFIED");
    } else {
      assert.ok(methods.includes(handover));
    }
  }

  await t.test("the updated Qoder bundles resolve the executable macOS helper outside ASAR", {
    skip: process.platform !== "darwin",
  }, async () => {
    const contents = join(root, "Hikoo.app", "Contents");
    const worker = join(contents, "Resources", "app.asar.unpacked", "runtime", "module-worker.mjs");
    const helper = join(contents, "Helpers", "hikoo-pty-helper");
    await mkdir(dirname(worker), { recursive: true });
    await writeFile(worker, `
import { pathToFileURL } from "node:url";
const { [process.argv[3]]: createAdapter } = await import(pathToFileURL(process.argv[2]).href);
const result = await createAdapter().configureGateway({
  entryPath: process.execPath, baseUrl: "https://example.invalid", modelId: "fixture", phase: "probe",
});
console.log(result.errorCode);
`);
    const qoders = upgrades.filter(({ name }) => name !== "trae");
    const probe = async ({ manifest, factory }) =>
      (await run(process.execPath, [worker, installedEntry(runtime, manifest), factory])).stdout.trim();
    for (const qoder of qoders) assert.equal(await probe(qoder), "DRIVER_UNAVAILABLE");
    await mkdir(dirname(helper));
    await copyFile(fileURLToPath(new URL("packages/ai-throne-runtime/dist/hikoo-pty-helper", vortex)), helper);
    for (const qoder of qoders) {
      // The probe reaches the permit check only once its packaged executable helper is available.
      assert.equal(await probe(qoder), "LOOPBACK_ABORT");
    }
  });
});

function installedEntry(runtime, manifest) {
  return join(runtime.layout.pluginsDir, manifest.id, manifest.version, "any", manifest.entry.module);
}
