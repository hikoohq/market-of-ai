import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { compareVersions, makeCatalog, packageFilesHash, validVersion } from "./catalog.mjs";
import { validateMcpRelease } from "./mcp-v4.mjs";
import { sealedSkillPayload, skillSubtreeDigest } from "./skill-v5.mjs";
import { verifyIndexCommit } from "./verify-index-commit.mjs";

function snap(pkgs, rollbackIntents = {}) {
  const packages = new Map();
  for (const [id, { manifest, files = [["readme.md", "hi"]] }] of Object.entries(pkgs)) {
    const list = [
      { path: "manifest.json", mode: "100644", bytes: Buffer.from(JSON.stringify(manifest)) },
      ...files.map(([p, text]) => ({ path: p, mode: "100644", bytes: Buffer.from(text) })),
    ];
    const hash = packageFilesHash(list);
    packages.set(id, {
      manifest,
      filesHash: hash,
      commit: () => "a".repeat(40),
      updatedAt: () => "2026-11-30T00:00:00Z",
    });
  }
  return {
    packages,
    rollbackIntents,
    taxonomySha: "0123456789abcdef",
    head: "b".repeat(40),
    time: "2026-11-30T00:00:00Z",
    repo: "hikoohq/market-of-ai",
    mirror: "",
  };
}

test("SemVer validation and ordering", () => {
  assert.equal(validVersion("1.0.0"), true);
  assert.equal(validVersion("1.2.3-beta.1"), true);
  assert.equal(validVersion("v1.0.0"), false);
  assert.equal(compareVersions("1.0.0-beta.1", "1.0.0") < 0, true);
  assert.equal(compareVersions("1.10.0", "1.2.0") > 0, true);
});

test("sealed Skill authors are optional and validated without changing the author bytes", () => {
  const entry = { path: "SKILL.md", mode: "100644", bytes: Buffer.from("---\nname: notes\ndescription: Review notes\n---\n") };
  const files = [{ path: "readme.md", mode: "100644", bytes: Buffer.from("# Notes\n") }, { ...entry, path: "payload/SKILL.md" }];
  const upstream = {
    repository: "example/skills", path: "skills/notes", commit: "a".repeat(40), subtree_sha256: skillSubtreeDigest([entry]),
  };
  const manifest = { id: "skills/notes", type: "skill", owner_github: "official", entrypoints: { skill: "payload/SKILL.md" } };
  assert.deepEqual(sealedSkillPayload({ ...manifest, upstream }, files), [entry]);
  const authored = { ...upstream, author: "  Notes Team  " };
  assert.deepEqual(sealedSkillPayload({ ...manifest, upstream: authored }, files), [entry]);
  assert.equal(authored.author, "  Notes Team  ");
  assert.throws(() => sealedSkillPayload({ ...manifest, upstream: { ...upstream, author: "Notes Team\n" } }, files), /upstream\.author/);
  assert.throws(() => sealedSkillPayload({ ...manifest, upstream: { ...upstream, typo: "Notes Team" } }, files), /未知字段/);
});

test("reviewed remote MCP sources allow attribution alongside the recipe endpoint", () => {
  const url = "https://docs.example.com/mcp";
  const upstream = { origin: "remote", reference: url, author: "Docs Team", repository: "https://github.com/example/docs-mcp" };
  const manifest = { id: "mcps/docs", type: "mcp", permissions: { shell: false, network: true, filesystem: "none", env: [] } };
  const recipe = { type: "http", url };
  assert.doesNotThrow(() => validateMcpRelease({ ...manifest, upstream }, recipe));
  assert.throws(() => validateMcpRelease({ ...manifest, upstream: { ...upstream, repository: "https://docs.example.com/source" } }, recipe), /GitHub/);
  assert.throws(() => validateMcpRelease({ ...manifest, upstream: { ...upstream, package_scope: "@docs" } }, recipe), /裸远程来源/);
});

test("immutable releases prevent overwriting published version and support declared rollback", () => {
  const baseManifest = {
    id: "identity-templates/demo",
    schema_version: "1.0",
    market_group: "people",
    type: "identity_template",
    version: "1.0.0",
    name: "Demo",
    summary: "Demo",
    license: "MIT",
    categories: ["研发"],
    owner_github: "official",
  };
  const v1 = makeCatalog(snap({ "identity-templates/demo": { manifest: baseManifest } }), null);
  assert.equal(v1.catalog_revision, 1);
  assert.equal(v1.releases.length, 1);

  assert.throws(
    () =>
      makeCatalog(
        snap({ "identity-templates/demo": { manifest: baseManifest, files: [["readme.md", "tampered"]] } }),
        v1,
      ),
    /不可覆盖/,
  );

  const v2Manifest = { ...baseManifest, version: "1.1.0" };
  const v2 = makeCatalog(
    snap({ "identity-templates/demo": { manifest: v2Manifest, files: [["readme.md", "v2"]] } }),
    v1,
  );
  assert.equal(v2.catalog_revision, 2);
  assert.equal(v2.releases.length, 2);

  const rolled = makeCatalog(
    snap(
      { "identity-templates/demo": { manifest: baseManifest } },
      { "identity-templates/demo": { from_version: "1.1.0", to_version: "1.0.0", reason: "regression" } },
    ),
    v2,
  );
  assert.equal(rolled.rollbacks.length, 1);
  assert.equal(rolled.items[0].version, "1.0.0");
});

test("community provenance stays with each release through upgrade and removal", () => {
  const id = "skills/community-notes";
  const community = { id, owner_github: "example-author", version: "1.0.0" };
  const first = makeCatalog(snap({ [id]: { manifest: community } }), null);
  assert.equal(first.releases[0].source, "community");

  // The original publisher only included source on the active item.
  const legacy = structuredClone(first);
  delete legacy.releases[0].source;
  const upgraded = makeCatalog(snap({ [id]: { manifest: { ...community, version: "1.1.0" } } }), legacy);
  const unlisted = makeCatalog(snap({}), upgraded);
  assert.deepEqual(unlisted.items, []);
  assert.deepEqual(unlisted.releases.map(r => [r.version, r.source]), [
    ["1.0.0", "community"], ["1.1.0", "community"],
  ]);
  assert.equal(unlisted.releases[0].content_sha256, first.releases[0].content_sha256);
  assert.equal(unlisted.releases[0].commit_sha, first.releases[0].commit_sha);
});

test("single-root repo re-anchors stale manifest history to V0 while multi-commit repos still reject missing anchors", (t) => {
  const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(scriptsDir, "..");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "market-single-root-test-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const env = {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: "Market Test",
    GIT_AUTHOR_EMAIL: "market-test@example.test",
    GIT_COMMITTER_NAME: "Market Test",
    GIT_COMMITTER_EMAIL: "market-test@example.test",
  };
  const runGit = (cwd, args) => execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const copy = (rel) => {
    const src = path.join(repoRoot, rel);
    const dst = path.join(tmp, "work", rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.cpSync(src, dst, { recursive: true });
  };

  // Minimal valid single-root market snapshot carrying stale old-history SHAs in manifest.json.
  const work = path.join(tmp, "work");
  fs.mkdirSync(work, { recursive: true });
  for (const rel of ["scripts", "taxonomy.json", "provider-presets/anthropic"]) copy(rel);
  const itemDir = path.join(work, "provider-presets", "anthropic");
  const itemManifest = JSON.parse(fs.readFileSync(path.join(itemDir, "manifest.json"), "utf8"));
  const staleSha = "1".repeat(40);
  const filesHash = packageFilesHash(
    fs.readdirSync(itemDir).sort().map((name) => ({
      path: name,
      mode: "100644",
      bytes: fs.readFileSync(path.join(itemDir, name)),
    })),
  );
  const staleSnap = makeCatalog(
    {
      packages: new Map([
        ["provider-presets/anthropic", { manifest: itemManifest, filesHash, commit: () => staleSha, updatedAt: () => "2026-12-01T00:00:00Z" }],
      ]),
      rollbackIntents: {},
      taxonomySha: "0123456789abcdef",
      head: staleSha,
      time: "2026-12-01T00:00:00Z",
      repo: "hikoohq/market-of-ai",
      mirror: "",
    },
    { catalog_revision: 1, items: [], releases: [], rollbacks: [] },
  );
  assert.equal(staleSnap.catalog_revision, 2);
  fs.writeFileSync(path.join(work, "manifest.json"), JSON.stringify(staleSnap, null, 2) + "\n");
  fs.writeFileSync(path.join(work, "owners.json"), JSON.stringify({ "provider-presets/anthropic": "official" }, null, 2) + "\n");

  runGit(work, ["init", "-q", "-b", "main"]);
  runGit(work, ["add", "-A"]);
  runGit(work, ["commit", "-q", "-m", "Initial single-root snapshot"]);
  const v0 = runGit(work, ["rev-parse", "HEAD"]).trim();

  // 1) validate --all passes on V0 despite stale anchor in manifest.json.
  execFileSync(process.execPath, [path.join(work, "scripts", "validate.mjs"), "--all", "--root", work], { cwd: work, env, stdio: "pipe" });

  // 2) Negative check: a child commit (non-root HEAD) with stale anchor MUST still fail.
  runGit(work, ["commit", "--allow-empty", "-q", "-m", "second commit"]);
  assert.throws(() => {
    execFileSync(process.execPath, [path.join(work, "scripts", "build-manifest.mjs"), "--repo", work, "--base-ref", "HEAD", "--source-ref", "HEAD"], { cwd: work, env, stdio: "pipe" });
  });
  runGit(work, ["reset", "--hard", "-q", v0]);

  // 3) build-manifest on single-root V0 re-anchors to V0 and increments catalog_revision to 3.
  execFileSync(process.execPath, [path.join(work, "scripts", "build-manifest.mjs"), "--repo", work, "--base-ref", v0, "--source-ref", v0], { cwd: work, env, stdio: "pipe" });
  const rebuilt = JSON.parse(fs.readFileSync(path.join(work, "manifest.json"), "utf8"));
  assert.equal(rebuilt.catalog_revision, 3);
  assert.equal(rebuilt.head_sha, v0);
  assert.equal(rebuilt.items[0].commit_sha, v0);
  assert.equal(rebuilt.releases[0].commit_sha, v0);

  // 4) Committing rebuilt index passes verify-index-commit deterministically.
  runGit(work, ["add", "manifest.json", "owners.json"]);
  runGit(work, ["commit", "-q", "-m", "chore(agora): rebuild manifest.json & owners.json [skip ci]"]);
  const c1 = runGit(work, ["rev-parse", "HEAD"]).trim();
  const verified = verifyIndexCommit({ repoRoot: work, baseRef: v0, sourceRef: v0, indexRef: c1 });
  assert.equal(verified.ok, true);
  assert.equal(verified.catalog_revision, 3);
  assert.equal(verified.manifest_head_sha, v0);
});
