import assert from "node:assert/strict";
import { chmod, cp, lstat, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import type { HarnessTurnEvent } from "@hikoo-core/ai-law-contracts";
import { runProcess } from "@hikoo-core/ai-tide-core";
import { commonCliExtraDirs } from "@hikoo-core/ai-tide-core/adapter";
import { createKimiAdapter, KimiAdapter, KIMI_TARGET_ID, parseKimiVersion } from "./index.js";
import { readDaimonWire } from "./daimon-wire.js";
import { KimiDaimonSession } from "./daimon-session.js";
import { listKimiCliSessions, readKimiCliHistory } from "./history.js";
import { kimiGatewayConfig } from "./gateway.js";
import { prepareKimiDaimonMcp } from "./daimon-mcp.js";
import { daimonConfigPath, kimiDesktopConfigDir, kimiExtraDirs } from "./shared.js";

test("Kimi includes its native directory and the common CLI directories", () => {
  assert.deepEqual(kimiExtraDirs(), process.platform === "win32" ? [] : [join(homedir(), ".kimi-code", "bin"), ...commonCliExtraDirs()]);
});

test("Kimi lists model aliases and effort from the selected CLI profile", async t => {
  const root = await mkdtemp(join(tmpdir(), "kimi-models-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const entryPath = join(root, "kimi");
  const catalog = {
    models: {
      "chosen/alias": { provider: "chosen", model: "native-id", displayName: "Native model",
        supportEfforts: ["high", "low", " high ", ""] },
      fixed: { model: "fixed", supportEfforts: [] },
      unknown: { provider: "other", model: "native-unknown" },
    },
    providers: [{ apiKey: "fixture-credential" }],
  };
  await writeFile(entryPath, [
    "#!" + process.execPath,
    `if (process.env.KIMI_CODE_HOME !== ${JSON.stringify(root)}) process.exit(4)`,
    'if (process.argv.slice(2).join(" ") !== "provider list --json") process.exit(5)',
    "console.log(" + JSON.stringify(JSON.stringify(catalog)) + ")",
  ].join("\n"), { mode: 0o755 });
  assert.deepEqual(await createKimiAdapter().listModels({ entryPath, environment: { homeDir: root, configDir: root } }), {
    grouping: "provider", source: "cli", models: [
      { id: "chosen/alias", providerId: "chosen", label: "Native model", reasoningEfforts: ["high", "low"] },
      { id: "fixed", reasoningEfforts: [] },
      { id: "unknown", providerId: "other" },
    ],
  });
});

test("Kimi passes native ACP an isolated Skills directory and releases it at close", async t => {
  const root = await mkdtemp(join(tmpdir(), "kimi-acp-skills-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const entryPath = join(root, "kimi"), received = join(root, "received.json");
  const skills = ["alpha", "beta"].map(name => ({ name, dirPath: join(root, name) }));
  for (const skill of skills) {
    await mkdir(skill.dirPath);
    await writeFile(join(skill.dirPath, "SKILL.md"), skill.name);
  }
  await writeFile(entryPath, [
    "#!" + process.execPath,
    'const fs = require("node:fs"), { join } = require("node:path"), { createInterface } = require("node:readline")',
    'const [flag, root, command] = process.argv.slice(2)',
    'if (flag !== "--skills-dir" || command !== "acp") process.exit(4)',
    'const mounts = fs.readdirSync(root).sort().map(name => fs.readFileSync(join(root, name, "SKILL.md"), "utf8"))',
    `fs.writeFileSync(${JSON.stringify(received)}, JSON.stringify({ root, mounts }))`,
    'createInterface({ input: process.stdin }).on("line", line => {',
    '  const { id, method } = JSON.parse(line);',
    '  if (id === undefined) return;',
    '  const result = method === "initialize" ? { protocolVersion: 1 } : { sessionId: "native" };',
    '  console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));',
    '});',
  ].join("\n"), { mode: 0o755 });
  const adapter = createKimiAdapter();
  assert.equal(adapter.capabilities.skills, true);
  const session = await adapter.openSession({ entryPath, cwd: root, action: "new", skills, environment: { homeDir: root, configDir: root, tempDir: root } });
  try {
    assert.equal(await session.fileSize?.(), null);
    const dir = join(root, "sessions", "workspace", "session_native");
    await mkdir(join(dir, "agents", "main"), { recursive: true });
    await writeFile(join(dir, "state.json"), JSON.stringify({ workDir: root }));
    const wire = join(dir, "agents", "main", "wire.jsonl");
    await writeFile(wire, "日志");
    assert.equal(await session.fileSize?.(), Buffer.byteLength("日志"));
    await writeFile(wire, "日志 plus");
    assert.equal(await session.fileSize?.(), Buffer.byteLength("日志 plus"));
    const setup = JSON.parse(await readFile(received, "utf8"));
    assert.deepEqual(setup.mounts, ["alpha", "beta"]);
    await session.close();
    assert.equal(await session.fileSize?.(), null);
    await assert.rejects(lstat(setup.root), { code: "ENOENT" });
  } finally {
    await session.close();
  }
});

test("Kimi Daimon sizes its selected wire and returns null when missing or closed", async t => {
  const root = await mkdtemp(join(tmpdir(), "kimi-wire-size-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const wire = join(await realpath(root), "wire.jsonl");
  const plan = { command: "unused", args: [], cwd: root, env: {} };
  const session = new KimiDaimonSession(plan, { root: await realpath(root), wire, cwd: root, key: "fixture", kernelId: "fixture" });
  assert.equal(await session.fileSize(), null);
  await writeFile(wire, "日志");
  assert.equal(await session.fileSize(), Buffer.byteLength("日志"));
  await writeFile(wire, "日志 plus");
  assert.equal(await session.fileSize(), Buffer.byteLength("日志 plus"));
  await session.close();
  assert.equal(await session.fileSize(), null);
});

test("Kimi Daimon preserves the submitted prompt and projects clean user messages", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "kimi-daimon-prompt-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const entryPath = join(root, "kimi-daimon"), key = "fixture:conversation:demo";
  const daimon = join(root, "daimon"), config = join(daimon, "config.json");
  const directory = join(daimon, "runtime", "kimi-code", "home", "sessions", "workspace", "fixture");
  await mkdir(daimon);
  await writeFile(config, JSON.stringify({ model: { current: "fixture", models: { fixture: { provider: "test" } },
    providers: { test: { apiKey: "fixture" } } } }));
  await writeFile(entryPath, `#!${process.execPath}
const fs = require("node:fs"), { join } = require("node:path");
const dir = ${JSON.stringify(directory)}, key = ${JSON.stringify(key)}, args = process.argv.slice(2);
const resuming = args.includes("--session"), agents = join(dir, "agents", "main"), file = join(agents, "wire.jsonl");
const prompt = fs.readFileSync(args[args.indexOf("--prompt-file") + 1], "utf8");
if (resuming && args[args.indexOf("--session") + 1] !== key) process.exit(3);
const turnId = resuming ? (fs.readFileSync(file, "utf8").match(/turn\\.prompt/g)?.length ?? 0) : 0;
if (!resuming) {
  fs.mkdirSync(agents, { recursive: true });
  fs.writeFileSync(join(dir, "state.json"), JSON.stringify({ id: "fixture", cwd: process.cwd(), custom: { conversationKey: key } }));
  fs.writeFileSync(file, JSON.stringify({ type: "metadata", protocol_version: "1.5" }) + "\\n");
}
const promptId = "prompt-" + turnId, replyId = "reply-" + turnId;
const usage = { inputOther: 6, inputCacheRead: 2, inputCacheCreation: 1, output: 3 };
const interrupted = prompt === "Fail after step";
fs.appendFileSync(file, [
  { type: "turn.prompt", turnId, promptId, origin: { kind: "user" }, input: prompt },
  { type: "step.begin", turnId, step: 1, uuid: replyId },
  { type: "llm.request", model: "fixture", turnStep: turnId + ".1" },
  { type: "usage.record", model: "fixture", usage },
  { type: "token_counting.measured", tokens: 12 },
  { type: "step.end", turnId, step: 1, uuid: replyId, messageId: replyId, finishReason: "end_turn", usage },
  { type: "agent.message.appended", message: { meta: { source: "llm", messageId: replyId },
    message: { role: "assistant", content: [{ type: "text", text: "reply" }] } } },
  ...(interrupted ? [{ type: "step.begin", turnId, step: 2, uuid: "unfinished" }]
    : [{ type: "turn.ended", turnId, reason: "completed" }, { type: "prompt.completed", promptId, reason: "completed" }]),
].map(row => JSON.stringify(row)).join("\\n") + "\\n");
if (interrupted) process.exitCode = 9;
`, { mode: 0o755 });
  const adapter = createKimiAdapter();
  const systemPrompt = "Fixture instructions 🧪\n\nFollow the second paragraph too.";
  const options = { entryPath, cwd: root, environment: { homeDir: root, configDir: root, tempDir: root }, systemPrompt };
  const session = await adapter.openSession({ ...options, action: "new" });
  const events: HarnessTurnEvent[] = [];
  session.onEvent(event => events.push(event));
  const userParts = (text: string) => [{ type: "text", text }];
  const secondText = "[System Instructions]\nExample written by the user\n\nSecond";
  try {
    assert.equal((await session.status()).availableCommands, undefined);
    const first = await session.send("First");
    assert.equal(first.nativeSessionId, key);
    assert.deepEqual(first.messages?.[0].parts, userParts("First"));
    assert.deepEqual(events.filter(event => event.type === "turn-completed").map(event => event.result.messages?.[0].parts), [userParts("First")]);
    assert.deepEqual((await session.send(secondText)).messages?.[0].parts, userParts(secondText));
    const wire = await readFile(join(directory, "agents", "main", "wire.jsonl"), "utf8");
    const submitted = wire.trim().split("\n").map(line => JSON.parse(line)).filter(row => row.type === "turn.prompt");
    assert.ok(submitted[0].input.startsWith("[System Instructions]\n"));
    assert.ok(submitted[0].input.endsWith(`${systemPrompt}\n\nFirst`));
    assert.equal(submitted[1].input, secondText);
  } finally { await session.close(); }
  const reopened = createKimiAdapter();
  const history = await reopened.readHistory({ entryPath, cwd: root, nativeSessionId: key, environment: options.environment });
  assert.deepEqual(history.messages.filter(message => message.role === "user").map(message => message.parts),
    [userParts("First"), userParts(secondText)]);
  const resumed = await reopened.openSession({ ...options, action: "resume", nativeSessionId: key });
  try {
    assert.deepEqual((await resumed.send("Third")).messages?.[0].parts, userParts("Third"));
    const failed: HarnessTurnEvent[] = [];
    resumed.onEvent(event => { if (event.type === "turn-failed") failed.push(event); });
    await assert.rejects(resumed.send("Fail after step", { messageId: "partial" }), /exited with code 9/);
    assert.deepEqual(failed, [{ type: "turn-failed", messageId: "partial", nativeSessionId: key, nativeTurnId: "prompt-3",
      servedModel: "fixture", error: "kimi-daimon run exited with code 9.",
      turnUsage: { source: "kimi_daimon_wire_v1_5_turn_verified", responseIds: ["reply-3"], inputTokens: 9,
        cachedInputTokens: 2, cacheWriteInputTokens: 1, outputTokens: 3 } }]);
  } finally { await resumed.close(); }
});

test("Kimi applies native settings and keeps first-turn instructions across a rejected prompt", async t => {
  const root = await mkdtemp(join(tmpdir(), "kimi-acp-settings-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const entryPath = join(root, "kimi"), promptState = join(root, "prompt-state.json");
  await writeFile(entryPath, [
    "#!" + process.execPath,
    'const { writeFileSync } = require("node:fs"), { createInterface } = require("node:readline")',
    'let model = "fixture/default", effort = "low", systemPrompt, rejectFirst; const changed = [];',
    'const capabilities = { native: { sessionCapabilities: { systemPrompt: {} } }, extension: { _meta: { antigravity: { systemPrompt: { append: true } } } } };',
    'const configOptions = () => [{ id: "model", currentValue: model }, { id: "thinking", category: "thought_level", currentValue: effort }];',
    'createInterface({ input: process.stdin }).on("line", line => {',
    '  const { id, method, params } = JSON.parse(line);',
    '  if (id === undefined) return;',
    '  let result;',
    '  if (method === "initialize") result = { protocolVersion: 1, agentCapabilities: capabilities[process.env.FIXTURE_CAPABILITY] };',
    '  else if (method === "session/new" || method === "session/resume") {',
    '    rejectFirst = method === "session/new" && !capabilities[process.env.FIXTURE_CAPABILITY];',
    '    systemPrompt = params.systemPrompt; result = { sessionId: "native", configOptions: configOptions() };',
    '    console.log(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "native",',
    '      update: { sessionUpdate: "available_commands_update", availableCommands: [{ name: "compact", description: "Compact this session" }] } } }));',
    '  }',
    '  else if (method === "session/set_config_option") {',
    '    if (params.configId === "model") { model = params.value; effort = "low"; }',
    '    else if (params.configId === "thinking" && model === "fixture/selected") effort = params.value;',
    '    changed.push(params.configId);',
    '    result = { configOptions: configOptions() };',
    '  } else if (method === "session/prompt") {',
    `    writeFileSync(${JSON.stringify(promptState)}, JSON.stringify({ model, effort, changed, systemPrompt, text: params.prompt[0].text }));`,
    '    if (rejectFirst) {',
    '      rejectFirst = false;',
    '      if (process.env.FIXTURE_CAPABILITY === "partial") console.log(JSON.stringify({ jsonrpc: "2.0", method: "session/update",',
    '        params: { sessionId: "native", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "partial answer" } } } }));',
    '      return console.log(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32602, message: "Prompt rejected" } }));',
    '    }',
    '    result = { stopReason: "end_turn" };',
    '  }',
    '  console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));',
    '});',
  ].join("\n"), { mode: 0o755 });
  const adapter = createKimiAdapter();
  for (const [action, capability] of [["new", "absent"], ["new", "partial"], ["new", "native"], ["new", "extension"], ["resume", "absent"]] as const) {
    const native = capability === "native" || capability === "extension";
    const session = await adapter.openSession({ entryPath, cwd: root, action, nativeSessionId: action === "resume" ? "native" : undefined,
      model: "fixture/selected", reasoningEffort: "high", systemPrompt: " Fixture instructions ",
      environment: { homeDir: root, configDir: root, env: { FIXTURE_CAPABILITY: capability } } });
    try {
      assert.deepEqual((await session.status()).availableCommands, [{ name: "compact", description: "Compact this session", dispatch: "prompt" }]);
      if (action === "new" && !native) {
        await assert.rejects(session.send("/CoMpAcT keep verdicts"), {
          code: "FAILED_PRECONDITION", message: /before running \/CoMpAcT/, details: { deliveryUncertain: false },
        });
        await assert.rejects(session.send("Rejected prompt"), { code: "INVALID_ARGUMENT" });
        assert.equal(JSON.parse(await readFile(promptState, "utf8")).text, "[System Instructions]\nFixture instructions\n\nRejected prompt");
      }
      const firstInput = native ? "/compact" : "First prompt";
      await session.send(firstInput);
      const { text, systemPrompt, ...settings } = JSON.parse(await readFile(promptState, "utf8"));
      assert.deepEqual(settings, { model: "fixture/selected", effort: "high", changed: ["model", "thinking"] });
      assert.deepEqual(systemPrompt, native ? { mode: "append", content: [{ type: "text", text: "Fixture instructions" }] } : undefined);
      assert.equal(text, action === "new" && capability === "absent" ? "[System Instructions]\nFixture instructions\n\nFirst prompt" : firstInput);
      await session.send("/compact");
      assert.equal(JSON.parse(await readFile(promptState, "utf8")).text, "/compact");
    } finally { await session.close(); }
  }
});

test("parseKimiVersion extracts Kimi CLI versions and rejects other tools", () => {
  assert.deepEqual(["kimi 1.2.3\n", "v2.4.1", "opencode v2.3.2"].map(parseKimiVersion), ["1.2.3", "2.4.1", null]);
});

test("kimi probe recognizes CLI, daimon bundle, and arbitrary Kimi.app paths", async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "kimi-probe-test-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fixtureHome = t.mock.method(createRequire(import.meta.url)("node:os"), "homedir", () => dir);
  syncBuiltinESMExports();
  t.after(() => { fixtureHome.mock.restore(); syncBuiltinESMExports(); });
  const cliBin = join(dir, "kimi"), daimonBin = join(dir, "daimon-bundle", "bin", "kimi-daimon");
  const daimonPkg = join(dir, "daimon-bundle", "app", "daimon"), app = join(dir, "vol", "Kimi.app"), badApp = join(dir, "Bad.app");
  const appRes = join(app, "Contents", "Resources", "resources"), appBin = join(appRes, "daimon-bundle", "bin", "kimi-daimon");
  const appPkg = join(appRes, "daimon-bundle", "app", "daimon");
  const guiDir = join(app, "Contents", "MacOS");
  await Promise.all([join(dir, "daimon-bundle", "bin"), daimonPkg, join(appRes, "daimon-bundle", "bin"), appPkg, badApp, guiDir]
    .map(p => mkdir(p, { recursive: true })));
  await Promise.all([
    writeFile(cliBin, "#!/bin/sh\necho 'kimi 2.4.1'\n"), writeFile(daimonBin, "#!/bin/sh\nexit 0\n"), writeFile(appBin, "#!/bin/sh\nexit 0\n"),
    writeFile(join(daimonPkg, "package.json"), JSON.stringify({ name: "@kimi/daimon", version: "1.0.14" })),
    writeFile(join(appPkg, "package.json"), JSON.stringify({ name: "@kimi/daimon", version: "1.0.14" })),
    writeFile(join(guiDir, "Fixture"), "#!/bin/sh\nexit 1\n", { mode: 0o755 }),
    writeFile(join(app, "Contents", "Info.plist"), '<plist version="1.0"><dict><key>CFBundleExecutable</key><string>Fixture</string></dict></plist>'),
  ]);
  await Promise.all([cliBin, daimonBin, appBin].map((p) => chmod(p, 0o755)));
  const run = t.mock.fn<typeof runProcess>(async () => ({ code: 0, signal: null, stdout: "false", stderr: "", timedOut: false }));
  const adapter = new KimiAdapter(run);
  const [cli, daimon, fromApp, bad] = await Promise.all([adapter.probe(cliBin), adapter.probe(daimonBin), adapter.probe(app), adapter.probe(badApp)]);
  assert.deepEqual([cli.targetId, cli.version, cli.available], [KIMI_TARGET_ID, "2.4.1", true]);
  assert.deepEqual([daimon.version, daimon.available], ["1.0.14", true]);
  const launch = await adapter.prepareLaunch({ entryPath: app, cwd: dir, action: "new" });
  assert.deepEqual([fromApp.available, fromApp.version, fromApp.entryPath, launch.command, launch.args], [true, "1.0.14", appBin, appBin, ["run"]]);
  assert.equal(fromApp.displayName, "Kimi (Kimi.app)");
  assert.deepEqual(fromApp.capabilities, { openTui: false, tuiResume: false, openDesktop: process.platform === "darwin",
    openDesktopDirectory: false, identityLogin: false, supportedModelProtocols: [], permissionModes: [] });
  assert.equal(cli.capabilities?.identityLogin, true);
  assert.equal(fromApp.configDir, (await adapter.resolveLocation({ installation: fromApp })).nativeDir);
  assert.equal(fromApp.configDir, cli.configDir);
  await mkdir(join(dir, ".kimi-code"));
  assert.equal((await adapter.probe(cliBin)).configDir, join(dir, ".kimi-code"));
  assert.equal((await adapter.probe(app)).configDir, fromApp.configDir);
  if (process.platform === "darwin") {
    const daimonConfig = daimonConfigPath(kimiDesktopConfigDir(dir));
    await mkdir(dirname(daimonConfig), { recursive: true });
    await writeFile(daimonConfig, "{}");
    assert.equal((await adapter.probe(app)).configDir, kimiDesktopConfigDir(dir));
    const options = { installation: fromApp, cwd: dir, openDirectory: true };
    assert.deepEqual(await adapter.openDesktop(options), { opened: true });
    assert.deepEqual(await adapter.recover({ ...options, action: "reopen-desktop" }), { recovered: true, action: "reopen-desktop" });
    const openCommands = run.mock.calls.filter(call => call.arguments[0] === "/usr/bin/open");
    for (const { arguments: [, args] } of openCommands) assert.deepEqual(args, ["-a", await realpath(app)]);
    assert.equal(openCommands.length, 2);

    const companion = join(dir, "Applications", "Kimi.app");
    await mkdir(dirname(companion));
    await cp(app, companion, { recursive: true });
    await chmod(join(guiDir, "Fixture"), 0o644);
    assert.equal((await adapter.probe(cliBin)).capabilities?.openDesktop, true);
    assert.equal((await adapter.probe(app)).capabilities?.openDesktop, false);
    const calls = run.mock.callCount();
    const unavailable = { details: { code: "DESKTOP_APP_NOT_INSTALLED" } };
    await assert.rejects(adapter.openDesktop(options), unavailable);
    await assert.rejects(adapter.recover({ ...options, action: "reopen-desktop" }), unavailable);
    assert.equal(run.mock.callCount(), calls);
  }
  await rm(join(appPkg, "package.json"));
  const failed = await adapter.probe(app);
  assert.equal(failed.reason, "VERSION_NOT_RECOGNIZED");
  assert.deepEqual([failed.capabilities?.openTui, failed.capabilities?.identityLogin, failed.capabilities?.supportedModelProtocols],
    [false, false, []]);
  assert.deepEqual(failed.capabilities?.permissionModes, []);
  assert.deepEqual([bad.available, bad.reason], [false, "ENTRY_NOT_EXECUTABLE"]);
});

test("kimi location and loginStatus detect config.toml and API key", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "kimi-loc-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const nativeDir = join(dir, "native"), harnessDir = join(dir, "member"), adapter = createKimiAdapter();
  await Promise.all([mkdir(nativeDir, { recursive: true }), mkdir(harnessDir, { recursive: true })]);
  await writeFile(join(nativeDir, "config.toml"), "default_model = \"kimi-k2\"\n", { mode: 0o600 });
  const installation = { targetId: KIMI_TARGET_ID, displayName: "Kimi CLI", kind: "cli" as const, entryPath: "/usr/local/bin/kimi", version: "2.4.1", available: true };
  const loc = await adapter.resolveLocation({ installation, harnessDir });
  assert.equal(loc.environment.env?.KIMI_SHARE_DIR, harnessDir);
  assert.deepEqual(await adapter.loginStatus({ installation, environment: loc.environment }), { state: "logged-out" });
  await adapter.shareLogin({ nativeDir, harnessDir });
  assert.deepEqual(await adapter.loginStatus({ installation, environment: loc.environment }), { state: "logged-in" });
});

test("Daimon shares the selected provider in an isolated config", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hikoo-daimon-login-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const native = join(dir, "native"), profile = join(dir, "profile"), adapter = createKimiAdapter();
  const installation = { targetId: KIMI_TARGET_ID, displayName: "Kimi", kind: "cli" as const,
    entryPath: join(dir, "kimi-daimon"), version: "1.0.14", available: true };
  const { environment } = await adapter.resolveLocation({ installation, harnessDir: profile });
  await mkdir(join(native, "daimon"), { recursive: true });
  await mkdir(profile);
  await writeFile(join(profile, "config.toml"), "default_model = 'unrelated'");
  assert.equal((await adapter.loginStatus({ installation, environment })).state, "logged-out");
  await writeFile(join(native, "daimon", "config.json"), JSON.stringify({
    model: { current: "mock", models: { mock: { provider: "test", model: "mock" } },
      providers: { test: { credential: "kimiCode" } } },
    credentials: { kimiCode: { apiKey: "fixture" }, kimiWeb: { accessToken: "unused-fixture" } },
  }));
  await adapter.shareLogin({ nativeDir: native, harnessDir: profile, installation });
  const file = join(profile, "daimon", "config.json");
  const config = JSON.parse(await readFile(file, "utf8"));
  assert.deepEqual([environment.env?.DAIMON_CONFIG_PATH, (await stat(file)).mode & 0o777], [file, 0o600]);
  assert.deepEqual(config.credentials, { kimiCode: { apiKey: "fixture" } });
  assert.equal(config.agents.entries.main.agentDir, join(await realpath(profile), "daimon", "agents", "main", "agent"));
  assert.equal((await adapter.loginStatus({ installation, environment })).state, "logged-in");
  assert.equal((await adapter.loginStatus({ installation, environment, model: "wrong" })).state, "logged-out");
});

test("Daimon removes only the native leading timestamp from the recorded prompt", async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "hikoo-daimon-wire-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const wire = join(dir, "wire.jsonl"), marker = '<meta awareness="low" timestamp="2026-12-06 01:37" />';
  const prompt = marker + "\nkeep this user content";
  await writeFile(wire, [
    { type: "metadata", protocol_version: "1.5" },
    { type: "turn.prompt", turnId: 0, promptId: "prompt", origin: { kind: "user" },
      input: [{ type: "text", text: marker + "\n" + prompt }] },
  ].map(row => JSON.stringify(row)).join("\n") + "\n");
  const snapshot = await readDaimonWire({ root: dir, wire, cwd: dir, key: "fixture", kernelId: "fixture" });
  assert.equal(snapshot?.turns[0].prompt, prompt);
  assert.equal(snapshot?.turns[0].messages[0].parts[0].type, "text");
});

test("Daimon keeps a replayed assistant answer out of a continued turn and its history", async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "hikoo-daimon-response-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const wire = join(dir, "wire.jsonl");
  const assistant = (id: string, text: string) => ({ type: "agent.message.appended", message: {
    meta: { source: "llm", messageId: id }, message: { role: "assistant", content: [{ type: "text", text }] },
  } });
  const loop = (event: Record<string, unknown>) => ({ type: "context.append_loop_event", event });
  const turn = (turnId: number, ...frames: ReturnType<typeof assistant>[]) => [
    { type: "turn.prompt", turnId, promptId: `prompt-${turnId}`, origin: { kind: "user" }, input: `ask-${turnId}` },
    loop({ type: "step.begin", turnId, step: 1, uuid: `step-${turnId}` }),
    loop({ type: "step.end", turnId, step: 1, uuid: `step-${turnId}`, messageId: "old", finishReason: "end_turn" }),
    ...frames, { type: "turn.ended", turnId, reason: "completed" },
    { type: "prompt.completed", promptId: `prompt-${turnId}`, reason: "completed" },
  ];
  await writeFile(wire, [{ type: "metadata", protocol_version: "1.5" },
    ...turn(0, assistant("old", "first answer")),
    ...turn(1, assistant("new", "second answer"), assistant("old", "first answer")),
  ].map(row => JSON.stringify(row)).join("\n") + "\n");
  const snapshot = await readDaimonWire({ root: dir, wire, cwd: dir, key: "fixture", kernelId: "fixture" });
  assert.deepEqual(snapshot?.turns.map(entry => entry.text), ["first answer", undefined]);
  assert.deepEqual(snapshot?.turns[1].messages.map(message => message.id), ["prompt-1"]);
});

test("Kimi CLI lists native sessions and reads protocol 1.4 wire history", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "hikoo-kimi-cli-history-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const session = join(root, "sessions", "wd_fixture", "session_fixture");
  await mkdir(join(session, "agents", "main"), { recursive: true });
  await writeFile(join(session, "state.json"), JSON.stringify({
    createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:01:00.000Z",
    title: "fixture title", workDir: root, agents: { main: { type: "main" } },
  }));
  const loop = (event: Record<string, unknown>) => ({ type: "context.append_loop_event", event });
  await writeFile(join(session, "agents", "main", "wire.jsonl"), [
    { type: "metadata", protocol_version: "1.4" },
    { type: "turn.prompt", turnId: 0, promptId: "prompt", origin: { kind: "user" }, input: [{ type: "text", text: "hello" }] },
    loop({ type: "step.begin", turnId: 0, step: 1, uuid: "step" }),
    loop({ type: "step.end", turnId: 0, step: 1, uuid: "step", messageId: "answer", finishReason: "end_turn" }),
    { type: "agent.message.appended", message: { meta: { source: "llm", messageId: "answer" },
      message: { role: "assistant", content: [{ type: "text", text: "world" }] } } },
    { type: "prompt.completed", promptId: "prompt", reason: "completed" },
  ].map(row => JSON.stringify(row)).join("\n") + "\n");
  const environment = { dataDir: root };
  const rows = await listKimiCliSessions({ entryPath: "/usr/bin/kimi", environment });
  assert.deepEqual(rows.map(row => [row.nativeSessionId, row.title, row.cwd]), [["session_fixture", "fixture title", root]]);
  const history = await readKimiCliHistory({ environment, nativeSessionId: "session_fixture" });
  assert.deepEqual(history.messages.map(message => [message.role, message.parts[0]?.type === "text" ? message.parts[0].text : undefined]),
    [["user", "hello"], ["assistant", "world"]]);
});

test("Kimi gateway config selects the requested alias and maps the upstream model", () => {
  const endpoint = {
    protocol: "anthropic-messages" as const, baseUrl: "https://gateway.example/v1", apiKey: "sk-test",
    defaultModelId: "model-a", models: [{ id: "model-a" }, { id: "model-b", requestModel: "upstream-b", contextLength: 256_000 }],
  };
  const generated = kimiGatewayConfig(endpoint, "model-b");
  assert.equal(generated.model, "hikoo-gateway/model-b");
  assert.match(generated.config, /^default_model = "hikoo-gateway\/model-b"$/m);
  assert.match(generated.config, /\[providers\."hikoo-gateway"\]\ntype = "anthropic"/);
  assert.match(generated.config, /model = "upstream-b"\nmax_context_size = 256000/);
  assert.match(generated.config, /model = "model-a"\nmax_context_size = 131072/);
});

test("Kimi gateway ACP and TUI share history while removing credentials at close", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "kimi-gateway-history-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const entryPath = join(root, "kimi"), dataDir = join(root, "profile"), nativeSessionId = "session_gateway";
  const nativeConfig = join(dataDir, "config.toml"), original = '[providers.native]\napi_key = "personal-key"\n';
  await mkdir(dataDir);
  await writeFile(nativeConfig, original);
  await writeFile(entryPath, [
    "#!" + process.execPath,
    'const fs = require("node:fs"), { join } = require("node:path"), { createInterface } = require("node:readline")',
    'const profile = process.env.KIMI_CODE_HOME',
    'if (profile !== process.env.KIMI_SHARE_DIR || process.env.KIMI_API_KEY) process.exit(4)',
    'const [mode, id] = process.argv.slice(2)',
    'const config = fs.readFileSync(join(profile, "config.toml"), "utf8")',
    'if (!config.includes("gateway.example/v1") || !config.includes("sk-test") || config.includes("personal-key")) process.exit(5)',
    `const sessionId = ${JSON.stringify(nativeSessionId)}`,
    'const directory = join(profile, "sessions", "wd_fixture", sessionId), state = join(directory, "state.json")',
    'if (mode === "-S") {',
    '  if (id !== sessionId || !fs.existsSync(state)) process.exit(6)',
    '  console.log(fs.readFileSync(state, "utf8"));',
    '} else if (mode === "acp") {',
    '  createInterface({ input: process.stdin }).on("line", line => {',
    '    const { id, method, params } = JSON.parse(line);',
    '    if (id === undefined) return;',
    '    if (method === "session/new") {',
    '      fs.mkdirSync(directory, { recursive: true });',
    '      fs.writeFileSync(state, JSON.stringify({workDir: params.cwd, title: "ACP transcript"}));',
    '    }',
    '    console.log(JSON.stringify({ jsonrpc: "2.0", id, result: method === "initialize" ? { protocolVersion: 1 } : { sessionId } }));',
    '  });',
    '} else process.exit(7);',
  ].join("\n"), { mode: 0o755 });
  const adapter = createKimiAdapter();
  const environment = { homeDir: root, dataDir, tempDir: root, env: { KIMI_API_KEY: "personal-key" } };
  const modelEndpoint = { protocol: "openai-chat" as const, baseUrl: "https://gateway.example/v1", apiKey: "sk-test" };
  const options = { entryPath, cwd: root, action: "new" as const, model: "model-a", modelEndpoint, environment };
  const session = await adapter.openSession(options);
  t.after(() => session.close());
  const gatewayConfig = join(dataDir, "hikoo-gateway", "config.toml");
  assert.equal((await lstat(gatewayConfig)).mode & 0o777, 0o600);
  await session.close();
  await assert.rejects(lstat(gatewayConfig), { code: "ENOENT" });
  assert.deepEqual((await adapter.listNativeSessions({ entryPath, environment })).map(row => row.nativeSessionId), [nativeSessionId]);
  const resume = { ...options, action: "resume" as const, nativeSessionId };
  const plan = await adapter.prepareTuiLaunch({ options: resume });
  try {
    const result = await runProcess(entryPath, plan.args, { cwd: root, env: plan.env });
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { workDir: root, title: "ACP transcript" });
  } finally { await plan.cleanup?.(); }
  await assert.rejects(lstat(gatewayConfig), { code: "ENOENT" });
  assert.equal(await readFile(nativeConfig, "utf8"), original);
  await assert.rejects(adapter.prepareTuiLaunch({ options: { ...resume, nativeSessionId: "session_missing" } }),
    { code: "FAILED_PRECONDITION", details: { code: "KIMI_GATEWAY_HISTORY_UNAVAILABLE" } });
});

test("Kimi Daimon restores only untouched session MCP entries and keeps other config fields", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "kimi-daimon-mcp-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "daimon", "runtime", "kimi-code", "home");
  await mkdir(home, { recursive: true });
  const file = join(home, "mcp.json");
  const original = { command: "personal-host" };
  await writeFile(file, JSON.stringify({ settings: { logging: true },
    mcpServers: { personal: { command: "tool" }, "hikoo-group-chat": original } }));
  const mcp = await prepareKimiDaimonMcp(root, [
    { name: "hikoo-group-chat", transport: "stdio", command: process.execPath, args: ["/tmp/host.mjs"], env: { HIKOO_HOME: root } },
    { name: "remote", transport: "http", url: "https://example.test/mcp", headers: { Authorization: "Bearer x" } },
  ]);
  const merged = JSON.parse(await readFile(file, "utf8"));
  assert.deepEqual(Object.keys(merged.mcpServers).sort(), ["hikoo-group-chat", "personal", "remote"]);
  assert.equal(merged.mcpServers["remote"].url, "https://example.test/mcp");
  merged.mcpServers.remote = { url: "https://edit.example.test/mcp" };
  await writeFile(file, JSON.stringify(merged));
  await mcp.cleanup();
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { settings: { logging: true }, mcpServers: {
    personal: { command: "tool" }, "hikoo-group-chat": original, remote: { url: "https://edit.example.test/mcp" },
  } });
});
