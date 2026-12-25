import * as assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AgentDesktopAdapter, createAgentDesktopAdapter } from "./index.js";
import { loadDesktopProfile } from "./profile.js";

test("agent desktop profile overrides window matching and focus settings", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agent-desktop-profile-"));
  const previous = process.env.HIKOO_HOME;
  process.env.HIKOO_HOME = root;
  t.after(async () => {
    if (previous === undefined) delete process.env.HIKOO_HOME;
    else process.env.HIKOO_HOME = previous;
    await rm(root, { recursive: true, force: true });
  });
  const defaults = { targetId: "fixture", displayName: "Fixture", appPaths: ["/Applications/Fixture.app"],
    processNames: ["Fixture"], appNames: ["Fixture"], nativeDir: "/tmp/fixture" };
  assert.equal(await loadDesktopProfile(defaults), defaults);
  await mkdir(join(root, "agent-desktop"), { recursive: true });
  const profile = join(root, "agent-desktop", "fixture.json");
  const adapter = createAgentDesktopAdapter(defaults);
  assert.equal(adapter.capabilities.dispatchOnly, true);
  await writeFile(profile, "{");
  await assert.rejects(adapter.loginStatus(), { code: "FAILED_PRECONDITION" });
  await writeFile(profile, JSON.stringify({
    processNames: ["Fixture 2"], submitKey: "cmd-enter", windowMatch: "regex", windowPattern: "^Sol\\d+",
    promptPreamble: "reply via MCP", restoreFocus: true, submitDelayMs: 400,
    mcpConfigPaths: ["~/.fixture/mcp.json"],
  }));
  assert.deepEqual(await loadDesktopProfile(defaults), { ...defaults, processNames: ["Fixture 2"],
    submitKey: "cmd-enter", windowMatch: "regex", windowPattern: "^Sol\\d+", promptPreamble: "reply via MCP",
    restoreFocus: true, submitDelayMs: 400, mcpConfigPaths: ["~/.fixture/mcp.json"] });
  assert.deepEqual(await adapter.loginStatus(), { state: "unknown" });
});

test("desktop launch passes a workspace only when the app supports the explicit request", async t => {
  const root = await mkdtemp(join(tmpdir(), "desktop-launch-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const app = join(root, "Fixture.app"), cwd = join(root, "My Workspace"), profileDir = join(root, "Profile");
  await mkdir(app);
  const defaults = { targetId: "fixture-desktop-launch", displayName: "Fixture", appPaths: [app],
    processNames: ["Fixture"], appNames: ["Fixture"], nativeDir: root, supportsUserDataDir: true };
  const installation = { ...defaults, kind: "desktop" as const, entryPath: app, available: true, version: "1.0.0" };
  const calls: Array<[string, string[]]> = [];
  const run = async (command: string, args: string[] = []) => {
    calls.push([command, args]);
    return { code: 0, stdout: "", stderr: "", signal: null, timedOut: false };
  };
  const ide = new AgentDesktopAdapter({ ...defaults, openDesktopDirectory: true }, run);
  await ide.openDesktop({ installation, cwd });
  await ide.openDesktop({ installation, cwd, openDirectory: false });
  await ide.openDesktop({ installation, cwd, openDirectory: true, environment: { configDir: profileDir } });
  const chat = new AgentDesktopAdapter(defaults, run);
  await chat.openDesktop({ installation, cwd, openDirectory: true });
  assert.deepEqual(calls, [
    ["/usr/bin/open", ["-a", app]],
    ["/usr/bin/open", ["-a", app]],
    ["/usr/bin/open", ["-n", "-a", app, cwd, "--args", "--user-data-dir=" + profileDir]],
    ["/usr/bin/open", ["-a", app]],
  ]);
});

test("desktop project entry uses the native profile unless isolation is explicit", async t => {
  const root = await mkdtemp(join(tmpdir(), "desktop-native-profile-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const app = join(root, "Applications", "Fixture.app"), cwd = join(root, "Team Workspace");
  const harnessDir = join(cwd, ".hikoo", "harness", "fixture");
  await Promise.all([mkdir(app, { recursive: true }), mkdir(harnessDir, { recursive: true })]);
  const nativeDir = join(root, "Users", "alice", "Library", "Application Support", "Fixture");
  const spec = { targetId: "fixture-native", displayName: "Fixture", appPaths: [app],
    processNames: ["Fixture"], appNames: ["Fixture"], nativeDir, supportsUserDataDir: true };
  const adapter = createAgentDesktopAdapter(spec);
  const installation = { ...spec, kind: "desktop" as const, entryPath: app, available: true, version: "1.0.0" };
  const launch = { cwd, entryPath: app, action: "new" as const };
  const native = await adapter.resolveLocation({ installation, harnessDir });
  assert.equal(native.nativeDir, nativeDir);
  assert.equal(native.environment?.homeDir, homedir());
  assert.equal(native.environment?.configDir, undefined);
  assert.deepEqual((await adapter.prepareLaunch({ ...launch, environment: native.environment })).args, ["-a", app]);
  for (const location of [{ isolatedConfig: true }, { identityProfileDir: join(harnessDir, "identity profile") }]) {
    const isolated = await adapter.resolveLocation({ installation, harnessDir, ...location });
    const dir = location.identityProfileDir ?? harnessDir;
    assert.equal(isolated.environment?.configDir, dir);
    assert.deepEqual((await adapter.prepareLaunch({ ...launch, environment: isolated.environment })).args,
      ["-n", "-a", app, "--args", "--user-data-dir=" + dir]);
  }
});
