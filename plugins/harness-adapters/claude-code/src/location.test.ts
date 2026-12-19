import { strict as assert } from "node:assert";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { test } from "node:test";
import { compareSemverDesc, discoverClaudeExecutables } from "./location.js";

test("Claude orders numeric version folders newest first and unmatched names last", () => {
  const versions = ["current", "2.9.12", "2.10.3-rc.1", "2.10.1", "v2.11.0", "10.0.0", "2.10.2"];
  assert.deepEqual(versions.sort(compareSemverDesc).slice(0, 4), ["10.0.0", "2.10.2", "2.10.1", "2.9.12"]);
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
