import * as assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import type { HarnessAuthEvent, HarnessInstallation } from "@hikoo-core/ai-law-contracts";
import { CODEX_TARGET_ID, createCodexAdapter } from "./index.js";

const authUrl = "https://example.test/sign-in?state=fixture";
const loginId = "fixture-login";
const fileAuth = 'cli_auth_credentials_store="file"';
const timeout = { timeout: 10_000 };

async function fixture(t: TestContext, outcome = "pending", browserUrl = authUrl) {
  const root = await mkdtemp(join(tmpdir(), "codex-auth-test-"));
  const fakeHome = join(root, "home");
  const bundle = join(root, "Fixture.app");
  const executable = join(bundle, "Contents", "Resources", "codex");
  const accountDir = join(fakeHome, "Library", "Application Support", "Hikoo", "private", "fixture", "harness-accounts", CODEX_TARGET_ID, "work");
  const browserLauncherPath = join(root, "browser-launcher");
  const homeKey = process.platform === "win32" ? "USERPROFILE" : "HOME";
  const previous = { [homeKey]: process.env[homeKey], BROWSER: process.env.BROWSER };
  process.env[homeKey] = fakeHome;
  process.env.BROWSER = browserLauncherPath;
  const adapter = createCodexAdapter();
  t.after(async () => {
    await adapter.dispose();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  });
  await Promise.all([mkdir(dirname(executable), { recursive: true }), mkdir(accountDir, { recursive: true })]);
  await writeFile(executable, `#!/usr/bin/env node
const fs = require("node:fs"), path = require("node:path");
const root = ${JSON.stringify(root)}, outcome = ${JSON.stringify(outcome)}, loginId = ${JSON.stringify(loginId)};
const args = process.argv.slice(2), home = process.env.CODEX_HOME;
if (args.includes("logout")) {
  fs.writeFileSync(path.join(root, "logout"), JSON.stringify(args));
  process.exit(0);
}
const env = Object.fromEntries(["HOME", "CODEX_HOME", "CODEX_SQLITE_HOME", "TMPDIR", "BROWSER"].map(key => [key, process.env[key]]));
fs.writeFileSync(path.join(root, "process.json"), JSON.stringify({ pid: process.pid, args, env }), { mode: 0o600 });
if (args[0] === "app-server") {
  const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
  const notify = (id, success, error = null) => send({ method: "account/login/completed", params: { loginId: id, success, error } });
  const save = () => {
    fs.writeFileSync(path.join(home, "auth.json"), "fixture", { mode: 0o644 });
    fs.writeFileSync(path.join(home, "auth.lock"), "");
  };
  require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
    const { id, method, params } = JSON.parse(line);
    if (method === "initialize") send({ id, result: {} });
    if (method === "account/login/start") {
      if (params.type !== "chatgpt") process.exit(2);
      notify("different-login", false);
      if (outcome === "early") {
        save();
        notify(loginId, true);
        notify(loginId, false);
      } else if (outcome !== "pending") {
        const watch = fs.watch(root, (_type, file) => {
          if (file !== "finish") return;
          watch.close();
          if (outcome === "exit") process.exit(2);
          if (outcome === "success") save();
          notify(loginId, outcome === "success", outcome === "expired" ? "authorization expired" : null);
        });
      }
      send({ id, result: { type: "chatgpt", loginId, authUrl: ${JSON.stringify(browserUrl)} } });
    }
    if (method === "account/login/cancel") {
      fs.writeFileSync(path.join(root, "cancel"), params.loginId);
      notify(loginId, false, "cancelled");
      send({ id, result: { status: "canceled" } });
    }
  });
} else if (args.includes("--device-auth")) {
  console.log("Visit https://example.test/codex/device and enter ABCD-1234");
  setInterval(() => {}, 1000);
} else process.exit(2);
`, { mode: 0o700 });
  await writeFile(browserLauncherPath, `#!/usr/bin/env node
require("node:fs").writeFileSync(${JSON.stringify(join(root, "opened"))}, process.argv[2]);
`, { mode: 0o700 });

  const installation: HarnessInstallation = {
    targetId: CODEX_TARGET_ID, displayName: adapter.displayName, kind: "cli", entryPath: bundle, version: "0.171.0", available: true,
  };
  const { environment } = await adapter.resolveLocation({ installation, identityProfileDir: accountDir });
  const events: HarnessAuthEvent[] = [];
  const event = new Promise<HarnessAuthEvent>(resolve => adapter.onAuthEvent(value => { events.push(value); resolve(value); }));
  return { adapter, installation, environment, browserLauncherPath, root, fakeHome, accountDir, events, event,
    processInfo: async (): Promise<{ pid: number; args: string[]; env: Record<string, string> }> =>
      JSON.parse(await readFile(join(root, "process.json"), "utf8")),
  };
}

const assertStopped = (pid: number) => assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });

test("Codex browser sign-in opens the isolated launcher and saves file credentials before completion", timeout, async t => {
  const f = await fixture(t, "success");
  assert.deepEqual(f.adapter.capabilities.authMethods, ["browser", "device-code"]);
  const flow = await f.adapter.authStart(f);
  assert.deepEqual(flow, { flowId: flow.flowId, kind: "browser", authUrl });
  assert.equal(await readFile(join(f.root, "opened"), "utf8"), authUrl);
  const { pid, args, env } = await f.processInfo();
  assert.deepEqual(args, ["app-server", "-c", fileAuth, "-c", `sqlite_home=${JSON.stringify(f.accountDir)}`]);
  assert.deepEqual([env.HOME, env.CODEX_HOME, env.CODEX_SQLITE_HOME, env.TMPDIR, env.BROWSER],
    [f.fakeHome, f.accountDir, f.accountDir, f.environment.tempDir, undefined]);
  assert.ok((await stat(f.environment.tempDir!)).isDirectory());
  await writeFile(join(f.root, "finish"), "");
  assert.deepEqual(await f.event, { flowId: flow.flowId, state: "completed" });
  assertStopped(pid);
  const auth = join(f.accountDir, "auth.json");
  if (process.platform !== "win32") assert.equal((await stat(auth)).mode & 0o777, 0o600);
  assert.deepEqual(await f.adapter.authLogout(f), { loggedOut: true });
  assert.deepEqual(JSON.parse(await readFile(join(f.root, "logout"), "utf8")), ["-c", fileAuth, "logout"]);
  await assert.rejects(stat(auth), { code: "ENOENT" });
  await assert.rejects(stat(join(f.accountDir, "auth.lock")), { code: "ENOENT" });
});

test("Codex settles an early matching completion once and skips opening the browser", timeout, async t => {
  const f = await fixture(t, "early");
  const { flowId } = await f.adapter.authStart(f);
  assert.deepEqual(f.events, [{ flowId, state: "completed" }]);
  await assert.rejects(stat(join(f.root, "opened")), { code: "ENOENT" });
  assertStopped((await f.processInfo()).pid);
});

for (const [outcome, reason] of [["expired", "LOGIN_EXPIRED"], ["failed", "LOGIN_FAILED"], ["exit", "LOGIN_FAILED"]]) {
  test(`Codex browser sign-in cleans up after ${outcome}`, timeout, async t => {
    const f = await fixture(t, outcome);
    const { flowId } = await f.adapter.authStart({ ...f, method: "browser", browserLauncherPath: undefined });
    await assert.rejects(stat(join(f.root, "opened")), { code: "ENOENT" });
    await writeFile(join(f.root, "finish"), "");
    assert.deepEqual(await f.event, { flowId, state: "failed", reason });
    assertStopped((await f.processInfo()).pid);
  });
}

for (const invalidUrl of ["http://example.test/sign-in", "https://user:pass@example.test/sign-in"]) {
  test(`Codex rejects unsafe browser URLs (${new URL(invalidUrl).protocol})`, timeout, async t => {
    const f = await fixture(t, "pending", invalidUrl);
    await assert.rejects(f.adapter.authStart(f), { code: "FAILED_PRECONDITION", details: { code: "LOGIN_FAILED" } });
    await assert.rejects(stat(join(f.root, "opened")), { code: "ENOENT" });
    assertStopped((await f.processInfo()).pid);
  });
}

for (const dispose of [false, true]) {
  test(`Codex ${dispose ? "dispose" : "cancel"} cancels the matching app-server login and reaps the process`, timeout, async t => {
    const f = await fixture(t);
    const { flowId } = await f.adapter.authStart(f);
    if (dispose) await f.adapter.dispose();
    else assert.deepEqual(await f.adapter.authCancel({ flowId }), { cancelled: true });
    assert.equal(await readFile(join(f.root, "cancel"), "utf8"), loginId);
    assert.deepEqual(f.events, [{ flowId, state: "cancelled" }]);
    assertStopped((await f.processInfo()).pid);
  });
}

test("Codex expiry cancels the pending browser login and reaps the process", timeout, async t => {
  const f = await fixture(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { flowId } = await f.adapter.authStart({ ...f, browserLauncherPath: undefined });
  t.mock.timers.tick(30 * 60_000);
  t.mock.timers.reset();
  assert.deepEqual(await f.event, { flowId, state: "failed", reason: "LOGIN_EXPIRED" });
  assert.equal(await readFile(join(f.root, "cancel"), "utf8"), loginId);
  assertStopped((await f.processInfo()).pid);
});

test("Codex keeps the device-code CLI flow and stops it on dispose", timeout, async t => {
  const f = await fixture(t);
  await assert.rejects(f.adapter.authStart({ ...f, method: "terminal" }), { code: "INVALID_ARGUMENT" });
  const flow = await f.adapter.authStart({ ...f, preferDeviceCode: true });
  assert.deepEqual(flow, { flowId: flow.flowId, kind: "device-code", userCode: "ABCD-1234", verificationUri: "https://example.test/codex/device" });
  const { pid, args, env } = await f.processInfo();
  assert.deepEqual(args, ["-c", fileAuth, "login", "--device-auth"]);
  assert.equal(env.CODEX_HOME, f.accountDir);
  await f.adapter.dispose();
  assert.deepEqual(f.events, [{ flowId: flow.flowId, state: "cancelled" }]);
  assertStopped(pid);
});
