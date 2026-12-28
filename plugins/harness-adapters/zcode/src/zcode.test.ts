import assert from "node:assert/strict";
import { appendFile, chmod, cp, lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { HarnessTurnEvent } from "@hikoo-core/ai-law-contracts";
import { isProcessAlive, type runProcess } from "@hikoo-core/ai-tide-core";
import { commonCliExtraDirs } from "@hikoo-core/ai-tide-core/adapter";
import { createZcodeAdapter, isSupportedZcodeVersion, parseZcodeVersion, ZcodeAdapter, ZCODE_TARGET_ID } from "./index.js";
import { zcodeProtocolMcpServers } from "./mcp.js";
import { prepareZcodeGatewayConfig, seedZcodeCliConfig } from "./provider.js";
import { zcodeExtraDirs } from "./shared.js";

async function temporary(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "zcode-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("ZCode uses the common CLI directories", () => {
  const dirs = zcodeExtraDirs();
  assert.deepEqual(dirs, commonCliExtraDirs());
  if (process.platform !== "win32") assert.ok(dirs.includes(join(homedir(), ".npm-global", "bin")));
});

test("ZCode reuses history workers, recovers from a hot exit and isolates storage", { timeout: 10_000 }, async t => {
  const root = await realpath(await temporary(t));
  const entryPath = join(root, "history-server.cjs"), attempts = join(root, "history-workers.jsonl");
  const crash = join(root, "crashed");
  await writeFile(entryPath, [
    'const { appendFileSync, existsSync, writeFileSync } = require("node:fs");',
    'const { createInterface } = require("node:readline");',
    'const storage = process.env.ZCODE_STORAGE_DIR;',
    'appendFileSync(' + JSON.stringify(attempts) + ', JSON.stringify({ pid: process.pid, storage }) + "\\n");',
    'createInterface({ input: process.stdin }).on("line", line => {',
    '  const { id, method, params } = JSON.parse(line);',
    '  if (method === "session/messages" && params.sessionId === "crash-once" && !existsSync(' + JSON.stringify(crash) + ')) {',
    '    writeFileSync(' + JSON.stringify(crash) + ', "1"); process.exit(1);',
    '  }',
    '  if (method === "session/messages" && params.sessionId === "long") {',
    '    const rows = Array.from({ length: 322 }, (_, i) => ({ id: "m" + (i + 1), role: "user", parts: [{ type: "text", text: "row" }] }));',
    '    return console.log(JSON.stringify({ id, result: { messages: rows.slice(-params.limit), truncated: params.limit < rows.length } }));',
    '  }',
    '  const rows = ["m1","m2","hidden","m3","m4"].map(id => ({ id, role: "user", synthetic: id === "hidden", parts: [{ type: "text", text: id }] }));',
    '  const result = method === "session/messages" && params.sessionId === "paged" ? { messages: rows.slice(-params.limit), truncated: params.limit < rows.length }',
    '    : method === "session/list" ? { sessions: [{ id: "existing", title: storage }] }',
    '    : method === "session/messages" ? { messages: [] } : {};',
    '  console.log(JSON.stringify({ id, result }));',
    '});',
  ].join("\n"));
  const workers = async () => (await readFile(attempts, "utf8")).trim().split("\n")
    .map(row => JSON.parse(row) as { pid: number; storage: string });
  const options = (name: string) => ({
    entryPath, cwd: root, environment: { homeDir: root, env: { ZCODE_STORAGE_DIR: join(root, name) } },
  });
  const adapter = new ZcodeAdapter();
  t.after(() => adapter.dispose());
  await Promise.all([
    adapter.listNativeSessions(options("account-a")),
    adapter.listNativeSessions(options("account-a")),
    adapter.readHistory({ ...options("account-a"), nativeSessionId: "existing" }),
  ]);
  assert.equal((await workers()).length, 1);

  await adapter.readHistory({ ...options("account-a"), nativeSessionId: "crash-once" });
  const afterCrash = await workers();
  assert.equal(afterCrash.length, 2);
  assert.equal(isProcessAlive(afterCrash[0].pid), false);
  assert.deepEqual((await adapter.listNativeSessions(options("account-b"))).map(session => session.title), [join(root, "account-b")]);
  assert.deepEqual((await workers()).map(worker => worker.storage), ["account-a", "account-a", "account-b"].map(name => join(root, name)));
  assert.equal(isProcessAlive(afterCrash[1].pid), false);
  await adapter.dispose();
  assert.equal((await workers()).filter(worker => isProcessAlive(worker.pid)).length, 0);
  await assert.rejects(adapter.listNativeSessions(options("account-b")), { code: "UNAVAILABLE" });

  const idle = new ZcodeAdapter(undefined, 35);
  t.after(() => idle.dispose());
  await idle.listNativeSessions(options("account-b"));
  const idlePid = (await workers()).at(-1)!.pid;
  for (let attempt = 0; attempt < 100 && isProcessAlive(idlePid); attempt++) await delay(20);
  assert.equal(isProcessAlive(idlePid), false);

  await t.test("W10-36 ZCode pages past hidden messages online and offline", async sub => {
    const adapter = new ZcodeAdapter();
    sub.after(() => adapter.dispose());
    const params = { ...options("account-a"), nativeSessionId: "paged", limit: 2 };
    const session = await adapter.openSession({ ...params, action: "resume" });
    try {
      for (const read of [(beforeId?: string) => session.history!({ limit: 2, beforeId }),
        (beforeId?: string) => adapter.readHistory({ ...params, beforeId })]) {
        const first = await read(), next = await read(first.oldestId);
        assert.deepEqual([first.messages.map(m => m.id), first.truncated, next.messages.map(m => m.id), next.truncated],
          [["m3", "m4"], true, ["m1", "m2"], false]);
      }
    } finally { await session.close(); }
  });

  await t.test("W10-36 ZCode reaches the first two rows of 322 with small pages", async sub => {
    const adapter = new ZcodeAdapter();
    sub.after(() => adapter.dispose());
    const read = (beforeId: string) => adapter.readHistory({ ...options("account-a"), nativeSessionId: "long", limit: 2, beforeId });
    const page = await read("m5");
    assert.deepEqual([page.messages.map(m => m.id), page.truncated], [["m3", "m4"], true]);
    const first = await read(page.oldestId!);
    assert.deepEqual([first.messages.map(m => m.id), first.truncated], [["m1", "m2"], false]);
  });
});

test("W4-34 ZCode exposes the newer rollout mtime and keeps protocol-only timestamps", { timeout: 10_000 }, async t => {
  const root = await temporary(t), storage = join(root, ".zcode"), entryPath = join(root, "history-server.cjs");
  const createdAt = "2026-01-01T00:00:00.000Z", updatedAt = "2026-01-02T00:00:00.000Z";
  const sessions = [
    { sessionId: "rollout", time: { created: Date.parse(createdAt), updated: updatedAt } },
    { id: "protocol-only", createdAt, updatedAt },
    { id: "undated" }, { id: "../outside" },
  ];
  await writeFile(entryPath, `require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
    const { id, method } = JSON.parse(line);
    const result = method === "session/list" ? { sessions: ${JSON.stringify(sessions)} } : {};
    console.log(JSON.stringify({ id, result }));
  });`);
  const rollout = join(storage, "cli", "rollout");
  const file = join(rollout, "model-io-rollout.jsonl");
  await mkdir(rollout, { recursive: true });
  await writeFile(file, '{"text":"initial"}\n');
  await utimes(file, new Date(createdAt), new Date(createdAt));
  const adapter = new ZcodeAdapter();
  t.after(() => adapter.dispose());
  const list = () => adapter.listNativeSessions({ entryPath, cwd: root, environment: { homeDir: root, env: { ZCODE_STORAGE_DIR: storage } } });
  assert.deepEqual((await list()).map(row => [row.nativeSessionId, row.createdAt, row.updatedAt]), [
    ["rollout", createdAt, updatedAt], ["protocol-only", createdAt, updatedAt], ["undated", undefined, undefined],
  ]);
  await appendFile(file, '{"text":"continued in ZCode"}\n');
  const resumed = new Date("2026-01-03T00:00:00.000Z");
  await utimes(file, resumed, resumed);
  assert.equal((await list())[0]?.updatedAt, resumed.toISOString());

  await t.test("BEAR-L2 reads rollout metadata once without following a symlink", async t => {
    const linked = join(await realpath(rollout), "model-io-undated.jsonl");
    await symlink(file, linked, "file");
    const fs = createRequire(import.meta.url)("node:fs/promises") as typeof import("node:fs/promises");
    const observed = t.mock.method(fs, "lstat");
    syncBuiltinESMExports();
    t.after(() => { observed.mock.restore(); syncBuiltinESMExports(); });
    const listed = await list();
    assert.equal(listed.find(row => row.nativeSessionId === "undated")?.updatedAt, undefined);
    assert.equal(observed.mock.calls.filter(call => call.arguments[0] === linked).length, 1);
  });
});

test("ZCode history binds a real macOS socket through a short temporary directory", { skip: process.platform !== "darwin", timeout: 10_000 }, async t => {
  const root = await temporary(t);
  const longTmp = join(root, "history-app-server-socket-path");
  const entryPath = join(root, "socket-worker.cjs"), attempts = join(root, "socket-workers.jsonl");
  await mkdir(longTmp);
  const socketName = "znr-14f16f6d-07dd-48ee-90d1-65fad924aab7.sock";
  assert.ok(Buffer.byteLength(join(longTmp, socketName)) > 104);
  await writeFile(entryPath, `
    const { appendFileSync, existsSync } = require("node:fs");
    const { createServer } = require("node:net");
    const { join } = require("node:path");
    const { createInterface } = require("node:readline");
    const tmp = process.env.TMPDIR;
    const socket = join(tmp, ${JSON.stringify(socketName)});
    const record = error => appendFileSync(${JSON.stringify(attempts)}, JSON.stringify({ tmp, socket, error }) + "\\n");
    const fail = error => { record(error); process.exit(1); };
    const server = createServer(c => c.end());
    server.on("error", error => fail(error.code)).listen(socket, () => {
      if (!existsSync(socket)) return fail("ENAMETOOLONG");
      record();
      if (process.env.ZCODE_STORAGE_DIR.endsWith("startup-failure")) process.exit(1);
      createInterface({ input: process.stdin }).on("line", line => {
        const { id, method } = JSON.parse(line);
        const result = method === "session/list" ? { sessions: [{ id: "existing" }] }
          : method === "session/messages" ? { messages: [] } : {};
        console.log(JSON.stringify({ id, result }));
      });
    });
  `);

  // Keep real socket files within the test's writable temporary directory.
  const allocate = mkdtemp;
  const shortDirs: string[] = [];
  const allocation = t.mock.method(createRequire(import.meta.url)("node:fs/promises"), "mkdtemp", async (prefix: string) => {
    if (prefix !== "/tmp/hikoo-zc-") return allocate(prefix);
    const dir = await allocate(join(tmpdir(), "zc"));
    shortDirs.push(dir);
    return dir;
  });
  syncBuiltinESMExports();
  t.after(async () => {
    allocation.mock.restore();
    syncBuiltinESMExports();
    await Promise.all(shortDirs.map(dir => rm(dir, { recursive: true, force: true })));
  });
  const workers = async () => (await readFile(attempts, "utf8")).trim().split("\n")
    .map(row => JSON.parse(row) as { tmp: string; socket: string; error?: string });
  const options = (name: string, tmp = longTmp, sandbox = false) => ({
    entryPath, cwd: root, environment: { homeDir: root, env: { TMPDIR: tmp, ZCODE_STORAGE_DIR: join(root, name),
      ...(sandbox && { HIKOO_SANDBOX_TMP_ROOT: root }) } },
  });
  const adapter = new ZcodeAdapter();
  t.after(() => adapter.dispose());
  await assert.rejects(adapter.listNativeSessions(options("sandboxed", longTmp, true)), { code: "UNAVAILABLE" });
  const [sandboxed] = await workers();
  assert.equal(sandboxed.tmp, longTmp);
  assert.match(sandboxed.error ?? "", /^(?:EINVAL|ENAMETOOLONG)$/);
  assert.equal(allocation.mock.callCount(), 0);

  assert.deepEqual((await adapter.listNativeSessions(options("account-a"))).map(session => session.nativeSessionId), ["existing"]);
  await adapter.readHistory({ ...options("account-a", join(longTmp, "other")), nativeSessionId: "existing" });
  const [, first] = await workers();
  assert.equal(allocation.mock.callCount(), 1);
  assert.equal((await workers()).length, 2);
  assert.equal(first.tmp, shortDirs[0]);
  assert.equal((await lstat(first.socket)).isSocket(), true);

  await adapter.listNativeSessions(options("account-b"));
  const [, , second] = await workers();
  await assert.rejects(lstat(first.tmp), { code: "ENOENT" });
  assert.equal((await lstat(second.socket)).isSocket(), true);
  await adapter.dispose();
  await assert.rejects(lstat(second.tmp), { code: "ENOENT" });

  const recovering = new ZcodeAdapter();
  t.after(() => recovering.dispose());
  await assert.rejects(recovering.listNativeSessions(options("startup-failure")), { code: "UNAVAILABLE" });
  await assert.rejects(lstat((await workers()).at(-1)!.tmp), { code: "ENOENT" });
  assert.deepEqual((await recovering.listNativeSessions(options("account-b"))).map(session => session.nativeSessionId), ["existing"]);

  const idle = new ZcodeAdapter(undefined, 35);
  t.after(() => idle.dispose());
  await idle.listNativeSessions(options("idle-account"));
  const idleTmp = (await workers()).at(-1)!.tmp;
  for (let attempt = 0; attempt < 100 && await lstat(idleTmp).catch(() => undefined); attempt++) await delay(20);
  await assert.rejects(lstat(idleTmp), { code: "ENOENT" });
});

test("ZCode lists configured model variants without exposing gateway or provider credentials", async t => {
  const root = await temporary(t), storage = join(root, ".zcode");
  await mkdir(join(storage, "v2"), { recursive: true });
  await writeFile(join(storage, "v2", "config.json"), JSON.stringify({ provider: {
    demo: { options: { apiKey: "fixture-key" }, models: {
      native: { name: "Native", reasoning: { variants: { off: {}, " high ": {}, high: {}, " ": {} } } },
      empty: { reasoning: { variants: {} } },
      unknown: {},
      disabled: { enabled: false },
    } },
    disabled: { enabled: false, models: { hidden: {} } },
    "hikoo-gateway": { models: { temporary: {} } },
  } }));
  assert.deepEqual(await createZcodeAdapter().listModels({ entryPath: join(root, "zcode"), environment: { homeDir: root } }), {
    grouping: "provider", source: "config", models: [
      { id: "demo/native", label: "Native", providerId: "demo", reasoningEfforts: ["off", "high"] },
      { id: "demo/empty", providerId: "demo", reasoningEfforts: [] },
      { id: "demo/unknown", providerId: "demo" },
    ],
  });
});

test("ZCode discovers supported builds and shares login through an isolated ZCODE_DATA_BASE_DIR", async (t) => {
  assert.deepEqual(["0.16.9\n", "zcode 1.0.0", "opencode v2.3.2"].map(parseZcodeVersion), ["0.16.9", "1.0.0", null]);
  assert.deepEqual(["0.16.9", "1.0.0", "0.15.9"].map(isSupportedZcodeVersion), [true, true, false]);
  const root = await realpath(await temporary(t));
  const fixtureHome = t.mock.method(createRequire(import.meta.url)("node:os"), "homedir", () => root);
  syncBuiltinESMExports();
  t.after(() => { fixtureHome.mock.restore(); syncBuiltinESMExports(); });
  const run = t.mock.fn<typeof runProcess>(async () => ({ code: 0, signal: null, stdout: "", stderr: "", timedOut: false }));
  const adapter = new ZcodeAdapter(run);
  for (const [version, supported] of [["0.16.9", true], ["0.12.0", false]] as const) {
    const entryPath = join(root, supported ? "zcode-ok" : "zcode-old");
    await writeFile(entryPath, `#!${process.execPath}\nconsole.log(${JSON.stringify(version)});\n`, { mode: 0o755 });
    const result = await adapter.probe(entryPath);
    assert.deepEqual([result.targetId, result.version, result.available], [ZCODE_TARGET_ID, version, supported]);
    assert.equal(result.capabilities?.identityLogin, supported);
  }
  const app = join(root, "ZCode.app"), appEntry = join(app, "Contents", "Resources", "glm", "zcode.cjs"), badApp = join(root, "Bad.app");
  const guiDir = join(app, "Contents", "MacOS");
  await Promise.all([mkdir(join(app, "Contents", "Resources", "glm"), { recursive: true }), mkdir(badApp), mkdir(guiDir, { recursive: true })]);
  await Promise.all([
    writeFile(appEntry, `console.log("0.16.9");\n`, { mode: 0o755 }),
    writeFile(join(guiDir, "Fixture"), "#!/bin/sh\nexit 1\n", { mode: 0o755 }),
    writeFile(join(app, "Contents", "Info.plist"), '<plist version="1.0"><dict><key>CFBundleExecutable</key><string>Fixture</string></dict></plist>'),
  ]);
  const appProbe = await adapter.probe(app), appLaunch = await adapter.prepareLaunch({ entryPath: app, cwd: root, action: "new" });
  assert.deepEqual([appProbe.available, appProbe.version, appProbe.entryPath, appLaunch.args[0]], [true, "0.16.9", appEntry, appEntry]);
  assert.equal(appProbe.displayName, "ZCode (ZCode.app)");
  assert.deepEqual(appProbe.capabilities, { openTui: false, tuiResume: false, openDesktop: process.platform === "darwin",
    openDesktopDirectory: false, identityLogin: false });
  if (process.platform === "darwin") {
    const options = { installation: appProbe, cwd: root, openDirectory: true };
    assert.deepEqual(await adapter.openDesktop(options), { opened: true });
    assert.deepEqual(run.mock.calls[0].arguments, ["/usr/bin/open", ["-a", await realpath(app)]]);
    const companion = join(root, "Applications", "ZCode.app");
    await mkdir(dirname(companion));
    await cp(app, companion, { recursive: true });
    await chmod(join(guiDir, "Fixture"), 0o644);
    assert.equal((await adapter.probe(join(root, "zcode-ok"))).capabilities?.openDesktop, true);
    assert.equal((await adapter.probe(app)).capabilities?.openDesktop, false);
    const unavailable = { details: { code: "DESKTOP_APP_NOT_INSTALLED" } };
    await assert.rejects(adapter.openDesktop(options), unavailable);
    await assert.rejects(adapter.recover({ ...options, action: "reopen-desktop" }), unavailable);
    assert.equal(run.mock.callCount(), 1);
  }
  const failed = await adapter.probe(badApp);
  assert.deepEqual([failed.available, failed.reason, failed.capabilities?.openTui, failed.capabilities?.identityLogin],
    [false, "ENTRY_NOT_EXECUTABLE", false, false]);
  const nativeDir = join(root, "native"), harnessDir = join(root, "member");
  const profile = join(harnessDir, ".zcode");
  await Promise.all([join(nativeDir, "cli"), join(nativeDir, "v2"), join(profile, "cli")].map(dir => mkdir(dir, { recursive: true })));
  const nativeConfig = join(nativeDir, "cli", "config.json");
  const config = join(profile, "cli", "config.json");
  await writeFile(nativeConfig, '{"mcp":{"personal":true}}', { mode: 0o600 });
  await symlink(nativeConfig, config);
  await writeFile(join(nativeDir, "v2", "provider_config.json"), '{"providers":[{"id":"demo"}]}', { mode: 0o600 });
  const installation = { targetId: ZCODE_TARGET_ID, displayName: "ZCode", kind: "cli" as const, entryPath: join(root, "zcode.cjs"), version: "0.16.9", available: true };
  const { environment } = await adapter.resolveLocation({ installation, harnessDir });
  assert.deepEqual([environment.homeDir, environment.env?.HOME, environment.env?.ZCODE_DATA_BASE_DIR, environment.env?.ZCODE_STORAGE_DIR],
    [harnessDir, harnessDir, harnessDir, profile]);
  assert.deepEqual(await adapter.loginStatus({ installation, environment }), { state: "logged-out" });
  await adapter.shareLogin({ nativeDir, harnessDir });
  assert.deepEqual(JSON.parse(await readFile(config, "utf8")), {});
  assert.equal(await readFile(nativeConfig, "utf8"), '{"mcp":{"personal":true}}');
  assert.equal((await lstat(join(profile, "v2", "provider_config.json"))).isSymbolicLink(), true);
  assert.deepEqual(await adapter.loginStatus({ installation, environment }), { state: "logged-in" });
});

test("ZCode supplies the managed account directory for credentials linked into a member profile", async t => {
  const fakeHome = await realpath(await temporary(t));
  const homeKey = process.platform === "win32" ? "USERPROFILE" : "HOME";
  const previousHome = process.env[homeKey];
  process.env[homeKey] = fakeHome;
  t.after(() => {
    if (previousHome === undefined) delete process.env[homeKey];
    else process.env[homeKey] = previousHome;
  });
  const identityProfileDir = join(fakeHome, "Library", "Application Support", "Hikoo", "private", "fixture", "harness-accounts", ZCODE_TARGET_ID, "work");
  const harnessDir = join(fakeHome, "workspace", "member");
  const credentials = join(identityProfileDir, ".zcode", "v2", "credentials.json");
  await mkdir(dirname(credentials), { recursive: true });
  await writeFile(credentials, '{"token":"fixture"}');
  const adapter = createZcodeAdapter();
  const installation = { targetId: ZCODE_TARGET_ID, displayName: "ZCode", kind: "cli" as const,
    entryPath: join(fakeHome, "zcode-fixture"), version: "0.16.9", available: true };

  const { nativeDir, environment } = await adapter.resolveLocation({ installation, harnessDir, identityProfileDir });
  await adapter.shareLogin({ installation, nativeDir, harnessDir, identityProfileDir });
  assert.equal(environment.accountDir, identityProfileDir);
  assert.deepEqual(environment.accountWritableFiles, [".zcode/v2/provider_config.json", ".zcode/v2/credentials.json", ".zcode/v2/config.json"]);
  const linkedCredentials = join(harnessDir, ".zcode", "v2", "credentials.json");
  assert.equal(await realpath(linkedCredentials), credentials);
  await writeFile(linkedCredentials, '{"token":"refreshed"}');
  assert.equal(await readFile(credentials, "utf8"), '{"token":"refreshed"}');
  assert.equal((await adapter.resolveLocation({ installation, identityProfileDir })).environment.accountDir, undefined);
});

test("ZCode keeps first-turn instructions through rejection and leaves resumed sessions intact", async (t) => {
  const cwd = await temporary(t), entryPath = join(cwd, "zcode.cjs"), promptsFile = join(cwd, "prompts.jsonl");
  const modesFile = join(cwd, "modes.jsonl");
  await writeFile(entryPath, `
const { createInterface } = require("node:readline");
const { appendFileSync } = require("node:fs");
const modeCalls = [];
let rejectNext = true;
const handlers = {
  "session/create": ({ mode }) => {
    appendFileSync(${JSON.stringify(modesFile)}, JSON.stringify(mode ?? null) + "\\n");
    return { sessionId: "fresh", settings: { model: { available: [
      { ref: { providerId: "provider", modelId: "chosen" } },
    ] } } };
  },
  "session/resume": ({ sessionId }) => ({ session: { sessionId, mode: sessionId === "already-yolo" ? "yolo" : "build" } }),
  "session/setModel": () => ({ ok: true }),
  "session/setMode": (params) => { modeCalls.push(params); return { ok: true }; },
  "session/send": ({ sessionId, inputId, content, modelSelection }) => {
    if (sessionId === "fresh") {
      appendFileSync(${JSON.stringify(promptsFile)}, JSON.stringify({ content, modelSelection: Boolean(modelSelection) }) + "\\n");
      if (modelSelection) throw new Error("Unrecognized key: modelSelection");
      if (rejectNext) { rejectNext = false; return { accepted: false, sessionId }; }
    }
    const send = (turnId, payload, type = "turn.completed") => console.log(JSON.stringify({
      method: "session/event", params: { sessionId, turnId, type, payload }
    }));
    if (content === "prompt failed early") {
      const notify = (params) => console.log(JSON.stringify({ method: "state.updated",
        params: { sessionId, scope: "session", reason: "prompt_failed", ...params } }));
      notify({ inputId: "previous-input", turnId: "old", revision: 3 });
      notify({ turnId: "new", revision: 2 });
      return { accepted: true, sessionId, stateRevision: 1 };
    }
    if (content === "meter failed") {
      send("current", { inputId }, "turn.started");
      const request = (type, requestId, spanId, usage) =>
        send("current", { type, requestId, spanId, usage, querySource: "main_turn" }, "session.updated");
      request("model_request_started", "billed", "first");
      request("model_request_started", "billed", "retry");
      request("model_request_completed", "billed", "first", { inputTokens: 5, outputTokens: 1, totalTokens: 6 });
      request("model_request_completed", "billed", "retry", { inputTokens: 17, outputTokens: 4, totalTokens: 21 });
      request("model_request_started", "unfinished");
      send("current", { inputId, error: { message: "failed after provider reply" } }, "turn.failed");
      return { accepted: true, sessionId, stateRevision: 1 };
    }
    send("old", { inputId: "old", response: "stale" });
    setImmediate(() => send("current", { inputId, response: JSON.stringify({ modeCalls, content }), toolCallCount: 0 }));
    return { accepted: true, sessionId, stateRevision: 1 };
  },
  "runtime/capabilities": () => ({}), "session/subscribe": () => ({}), "session/close": () => ({}),
};
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (!handlers[method]) return;
  try { console.log(JSON.stringify({ id, result: handlers[method](params) })); }
  catch (error) { console.log(JSON.stringify({ id, error: { message: error.message } })); }
});
`);
  const adapter = createZcodeAdapter(), resume = { entryPath, cwd, action: "resume" as const, systemPrompt: "Fixture instructions",
    environment: { homeDir: cwd, env: { HIKOO_SANDBOX_TMP_ROOT: cwd } } };
  const fresh = await adapter.openSession({ ...resume, action: "new", model: "provider/chosen" });
  try {
    await assert.rejects(fresh.send("rejected"), /did not accept/);
    const replayedPayloads = (await readFile(promptsFile, "utf8")).trim().split("\n").map(line => JSON.parse(line));
    const rejected = "[System Instructions]\nFixture instructions\n\nrejected";
    assert.deepEqual(replayedPayloads, [{ content: rejected, modelSelection: true }, { content: rejected, modelSelection: false }]);
    assert.deepEqual(JSON.parse((await fresh.send("first")).text ?? ""),
      { modeCalls: [], content: "[System Instructions]\nFixture instructions\n\nfirst" });
    assert.deepEqual(JSON.parse((await fresh.send("second")).text ?? ""), { modeCalls: [], content: "second" });
    const failed: HarnessTurnEvent[] = [];
    fresh.onEvent(event => { if (event.type === "turn-failed") failed.push(event); });
    const interrupted = await fresh.send("meter failed", { messageId: "meter" });
    assert.deepEqual(interrupted, { accepted: true, complete: false, messageId: "meter", nativeSessionId: "fresh",
      nativeTurnId: "current", error: "failed after provider reply", turnUsage: { source: "zcode_app_server_model_requests",
        responseIds: ["billed"], inputTokens: 17, outputTokens: 4, totalTokens: 21 } });
    assert.deepEqual(failed, [{ type: "turn-failed", messageId: "meter", nativeSessionId: "fresh",
      nativeTurnId: "current", error: interrupted.error, turnUsage: interrupted.turnUsage }]);
    const early = await fresh.send("prompt failed early", { signal: AbortSignal.timeout(2_000) });
    assert.deepEqual([early.complete, early.nativeTurnId, early.error],
      [false, "new", "ZCode app-server reported that the prompt failed."]);
  } finally { await fresh.close(); }
  for (const nativeSessionId of ["old-build", "already-yolo"]) {
    const session = await adapter.openSession({ ...resume, nativeSessionId });
    t.after(() => session.close());
    assert.equal(await session.fileSize?.(), null);
    const dir = join(cwd, ".zcode", "cli", "rollout");
    await mkdir(dir, { recursive: true });
    const file = join(dir, `model-io-${nativeSessionId}.jsonl`);
    await writeFile(file, "日志");
    assert.equal(await session.fileSize?.(), Buffer.byteLength("日志"));
    await writeFile(file, "日志 plus");
    assert.equal(await session.fileSize?.(), Buffer.byteLength("日志 plus"));
    const events: HarnessTurnEvent[] = [];
    session.onEvent(event => events.push(event));
    const result = await session.send("hi");
    assert.deepEqual(JSON.parse(result.text ?? ""), { modeCalls: [], content: "hi" });
    assert.deepEqual(events.filter(e => e.type === "turn-completed").map(e => e.result), [result]);
    assert.deepEqual(result.toolCalls, []);
    await session.close();
    assert.equal(await session.fileSize?.(), null);
  }

  for (const permissionMode of ["read-only", "full-access"] as const) {
    const created = await adapter.openSession({ ...resume, action: "new", permissionMode });
    await created.close();
    const resumed = await adapter.openSession({ ...resume, nativeSessionId: "old-build", permissionMode });
    try {
      const { modeCalls } = JSON.parse((await resumed.send("check mode")).text ?? "");
      assert.deepEqual(modeCalls, [{ sessionId: "old-build", mode: permissionMode === "read-only" ? "plan" : "yolo" }]);
    } finally { await resumed.close(); }
  }
  for (const permissionMode of ["inherit", "edits"] as const) {
    const created = await adapter.openSession({ ...resume, action: "new", permissionMode });
    await created.close();
  }
  assert.deepEqual((await readFile(modesFile, "utf8")).trim().split("\n").map(line => JSON.parse(line)), [null, "plan", "yolo", null, null]);

  const homeDir = join(cwd, "gateway-profile");
  const storage = join(homeDir, ".zcode");
  await mkdir(join(storage, "v2"), { recursive: true });
  const desktopConfig = join(storage, "v2", "config.json");
  const nativeConfig = JSON.stringify({ provider: { personal: { options: { apiKey: "personal-key" }, models: { native: {} } } } });
  await writeFile(desktopConfig, nativeConfig);
  const gateway = await adapter.openSession({ ...resume, nativeSessionId: "gateway-session",
    environment: { homeDir, env: { HIKOO_SANDBOX_TMP_ROOT: cwd } }, modelEndpoint: {
      protocol: "openai-chat", baseUrl: "https://gateway.example/v1", apiKey: "lease-key", defaultModelId: "model",
    } });
  t.after(() => gateway.close());
  const gatewayConfig = join(storage, "cli", "config.json");
  const config = JSON.parse(await readFile(gatewayConfig, "utf8"));
  assert.equal((await lstat(gatewayConfig)).mode & 0o777, 0o600);
  assert.equal(config.provider["hikoo-gateway"].options.apiKey, "lease-key");
  assert.equal(config.provider.personal, undefined);
  await gateway.close();
  assert.deepEqual(JSON.parse(await readFile(gatewayConfig, "utf8")), {});
  assert.equal((await lstat(gatewayConfig)).mode & 0o777, 0o600);
  assert.equal(await readFile(desktopConfig, "utf8"), nativeConfig);
});

test("ZCode consumes negotiated commands and verifies native command completion", { timeout: 10_000 }, async t => {
  const cwd = await temporary(t), entryPath = join(cwd, "server-fixture.cjs"), observed = join(cwd, "commands.jsonl");
  await writeFile(entryPath, `
const emit = (method, params) => console.log(JSON.stringify({ method, params }));
const sessionId = "fixture-session";
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line);
  const reply = result => console.log(JSON.stringify({ id, result }));
  if (method === "session/create") return reply({ session: { sessionId }, slashCommands: [
    { name: "compact", source: "builtin", description: "Compact context", inputHint: "/compact [instructions]" },
    { name: "team:check", source: "custom", description: "Check sources", inputHint: "/team:check path" },
    { name: "init", source: "builtin", description: "Initialize instructions" },
    { name: "workflow", source: "builtin", description: "Run a workflow" },
    { name: "goal", source: "builtin", description: "Manage a session goal" },
    { name: "plan", source: "builtin", description: "Switch composer mode" }
  ] });
  if (method === "session/send") {
    require("node:fs").appendFileSync(${JSON.stringify(observed)}, JSON.stringify({ method, content: params.content }) + "\\n");
    reply({ accepted: true, stateRevision: 5, sessionId });
    return emit("session/event", { sessionId, turnId: "turn-fixture", type: "turn.completed", payload: { inputId: params.inputId, response: params.content } });
  }
  if (method === "session/compact") {
    require("node:fs").appendFileSync(${JSON.stringify(observed)}, JSON.stringify({ method, instructions: params.instructions }) + "\\n");
    const fail = params.instructions === "fail", revision = fail ? 30 : 20;
    emit("state.updated", { sessionId: "other-session", scope: "session", reason: "session_compacted", revision: revision + 1 });
    emit("state.updated", { sessionId, scope: "session", reason: fail ? "session_compact_failed" : "session_compacted", revision: revision + 1 });
    emit("state.updated", { sessionId, scope: "session", reason: "session_compacted", revision: revision - 1 });
    const runtime = params.instructions === "missing revision" ? {} : { stateRevision: revision };
    return reply({ response: "", compact: { state: "accepted", inputId: params.inputId }, snapshot: { runtime } });
  }
  if (method === "session/goal") {
    require("node:fs").appendFileSync(${JSON.stringify(observed)}, JSON.stringify({ method, action: params.action, objective: params.objective }) + "\\n");
    const startedTurn = params.objective === "Unconfirmed goal" ? undefined : params.action === "replace";
    reply({ response: "Goal updated", startedTurn, snapshot: { session: { sessionId }, runtime: { stateRevision: 40 } } });
    if (startedTurn) {
      emit("session/event", { sessionId, turnId: "goal-turn", type: "turn.completed", payload: { inputId: params.inputId, response: "Goal ran" } });
      emit("state.updated", { sessionId, scope: "session", reason: "goal_continuation_completed", revision: 41 });
    }
    return;
  }
  reply({});
});
`);
  const session = await createZcodeAdapter().openSession({ entryPath, cwd, action: "new", systemPrompt: "Fixture instructions",
    environment: { homeDir: cwd, env: { HIKOO_SANDBOX_TMP_ROOT: cwd } } });
  t.after(() => session.close());
  try {
    assert.deepEqual((await session.status()).availableCommands, [
      { name: "compact", source: "builtin", dispatch: "rpc", description: "Compact context", argHint: "[instructions]" },
      { name: "team:check", source: "project", dispatch: "prompt", description: "Check sources", argHint: "path" },
      { name: "init", source: "builtin", dispatch: "prompt", description: "Initialize instructions" },
      { name: "workflow", source: "builtin", dispatch: "prompt", description: "Run a workflow" },
      { name: "goal", source: "builtin", dispatch: "rpc", description: "Manage a session goal" },
    ]);
    await assert.rejects(session.send("/team:check src"), { code: "FAILED_PRECONDITION" });
    assert.equal((await session.send("First")).complete, true);
    assert.equal((await session.send("/team:check src")).text, "/team:check src");
    assert.equal((await session.send("/init Notes")).text, "/init Notes");
    assert.equal((await session.invokeCommand!("compact", "keep edits")).complete, true);
    const failed = await session.invokeCommand!("compact", "fail");
    assert.deepEqual([failed.accepted, failed.complete, failed.error], [true, false, "ZCode compaction failed."]);
    const missingRevision = await session.invokeCommand!("compact", "missing revision");
    assert.deepEqual([missingRevision.accepted, missingRevision.complete], [true, false]);
    assert.match(missingRevision.error ?? "", /command revision/);
    assert.equal((await session.invokeCommand!("goal", "pause")).text, "Goal updated");
    const missingStart = await session.invokeCommand!("goal", "replace Unconfirmed goal");
    assert.deepEqual([missingStart.accepted, missingStart.complete], [true, false]);
    assert.match(missingStart.error ?? "", /whether \/goal started/);
    assert.equal((await session.invokeCommand!("goal", "replace Review sources")).text, "Goal ran");
    assert.deepEqual((await readFile(observed, "utf8")).trim().split("\n").map(line => JSON.parse(line)), [
      { method: "session/send", content: "[System Instructions]\nFixture instructions\n\nFirst" },
      { method: "session/send", content: "/team:check src" },
      { method: "session/send", content: "/init Notes" },
      { method: "session/compact", instructions: "keep edits" },
      { method: "session/compact", instructions: "fail" },
      { method: "session/compact", instructions: "missing revision" },
      { method: "session/goal", action: "pause" },
      { method: "session/goal", action: "replace", objective: "Unconfirmed goal" },
      { method: "session/goal", action: "replace", objective: "Review sources" },
    ]);
  } finally { await session.close(); }
});

test("ZCode maps host MCP servers to the app-server protocol shape", () => {
  assert.deepEqual(zcodeProtocolMcpServers([
    { name: "hikoo-group-chat", transport: "stdio", command: process.execPath, args: ["/tmp/host.mjs"], env: { HIKOO_HOME: "home" } },
    { name: "remote", transport: "http", url: "https://example.test/mcp", headers: { Authorization: "Bearer x" } },
  ]), [
    { name: "hikoo-group-chat", command: process.execPath, args: ["/tmp/host.mjs"], env: [{ name: "HIKOO_HOME", value: "home" }] },
    { name: "remote", type: "http", url: "https://example.test/mcp", headers: [{ name: "Authorization", value: "Bearer x" }] },
  ]);
});

test("ZCode gateway config isolates its lease and restores the original provider and model", async (t) => {
  const root = await temporary(t), cli = join(root, "cli"), file = join(cli, "config.json");
  await mkdir(cli, { recursive: true });
  const previous = { plugins: { demo: true }, model: { main: "native/model" },
    provider: { native: { name: "Native", kind: "anthropic", options: { apiKey: "personal-key", baseURL: "https://native" } } } };
  await writeFile(file, JSON.stringify(previous));
  const endpoint = {
    protocol: "openai-chat" as const, baseUrl: "https://gateway.example/v1", apiKey: "lease-key",
    defaultModelId: "model-a", models: [{ id: "model-a" }],
  };
  const gateway = await prepareZcodeGatewayConfig(root, endpoint, "model-a");
  t.after(gateway.restore);
  const generated = JSON.parse(await readFile(file, "utf8"));
  assert.equal(generated.model.main, "hikoo-gateway/model-a");
  assert.deepEqual(generated.provider["hikoo-gateway"].options, {
    baseURL: "https://gateway.example/v1", apiKey: "lease-key", apiKeyRequired: true,
  });
  assert.equal(generated.provider.native, undefined);
  assert.deepEqual(generated.plugins, { demo: true });
  await writeFile(file, JSON.stringify({ ...generated, plugins: { demo: false } }));
  await assert.rejects(prepareZcodeGatewayConfig(root, { ...endpoint, apiKey: "other-lease" }, "model-a"), { code: "BUSY" });
  await gateway.restore();
  await gateway.restore();
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { ...previous, plugins: { demo: false } });
});

test("ZCode seeds the headless CLI config from the desktop provider registry", async (t) => {
  const root = await temporary(t), storage = join(root, ".zcode");
  await mkdir(join(storage, "v2"), { recursive: true });
  await writeFile(join(storage, "v2", "config.json"), JSON.stringify({ provider: {
    disabled: { name: "Disabled", enabled: false, options: { apiKey: "x" }, models: { m: {} } },
    native: { name: "Native", kind: "anthropic", enabled: true, options: { apiKey: "key", baseURL: "https://native" }, models: { "glm-5": {} } },
  } }));
  await seedZcodeCliConfig(storage, [storage]);
  const cli = JSON.parse(await readFile(join(storage, "cli", "config.json"), "utf8"));
  assert.equal(cli.model.main, "native/glm-5");
  assert.equal(cli.provider.native.options.apiKey, "key");
  assert.equal(cli.provider.disabled, undefined);
});
