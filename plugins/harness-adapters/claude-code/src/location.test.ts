import { strict as assert } from "node:assert";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { test } from "node:test";
import { compareSemverDesc, discoverClaudeExecutables } from "./location.js";

test("Claude version folders use SemVer precedence", () => {
  const versions = ["2.9.9", "2.10.0-rc.2", "v2.10.0", "2.10.0-rc.10", "2.10.0-1"];
  assert.deepEqual(versions.sort(compareSemverDesc), ["v2.10.0", "2.10.0-rc.10", "2.10.0-rc.2", "2.10.0-1", "2.9.9"]);
  assert.equal(compareSemverDesc("2.1.353+one", "2.1.353+two"), 0);
});

test("Claude discovers Desktop binaries newest first and ignores the removed version", { skip: process.platform !== "darwin" }, async t => {
  const root = await mkdtemp(join(tmpdir(), "claude-desktop-location-"));
  const previousHome = process.env.HOME, previousPath = process.env.PATH;
  t.after(async () => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    await rm(root, { recursive: true, force: true });
  });
  const home = join(await realpath(root), "Users", "alice");
  const desktop = join(home, "Library", "Application Support", "Claude", "claude-code");
  const older = join(desktop, "2.1.345", "claude"), newer = join(desktop, "2.1.353", "claude");
  for (const path of [older, newer]) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, "", { mode: 0o700 });
  }
  process.env.HOME = home;
  process.env.PATH = dirname(older);
  const discoverDesktop = async () => (await discoverClaudeExecutables()).filter(path => path.startsWith(desktop + sep));
  assert.deepEqual(await discoverDesktop(), [newer, older]);
  await rm(dirname(older), { recursive: true });
  assert.deepEqual(await discoverDesktop(), [newer]);
});
