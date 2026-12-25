import * as assert from "node:assert/strict";
import { lstat, mkdir, readFile, readlink, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { connect } from "node:net";
import { homedir } from "node:os";
import { dirname, join, sep } from "node:path";
import { test } from "node:test";
import type { HarnessInstallation, HarnessTurnEvent } from "@hikoo-core/ai-law-contracts";
import { JsonRpcPeer, LineTransport, runProcess } from "@hikoo-core/ai-tide-core";
import { CodexAdapter } from "./index.js";
import { discoverCodexExecutables } from "./location.js";
import { appServer, temporary } from "./test/fixture.js";

const installation: HarnessInstallation = {
  targetId: "codex-cli", displayName: "Codex", kind: "cli", entryPath: join(homedir(), "tools", "codex"),
  available: true, version: "0.171.0",
};

test("Codex discovery preserves the stable npm-global alias outside PATH", { skip: process.platform === "win32" }, async t => {
  const root = await realpath(await temporary(t));
  const entry = join(root, "2.0.0", "codex"), stable = join(root, ".npm-global", "bin", "codex");
  await mkdir(dirname(entry), { recursive: true });
  await mkdir(dirname(stable), { recursive: true });
  await writeFile(entry, "", { mode: 0o755 });
  await symlink(entry, stable);
  const fixtureHome = t.mock.method(createRequire(import.meta.url)("node:os"), "homedir", () => root);
  syncBuiltinESMExports();
  const previous = process.env.PATH;
  t.after(() => {
    fixtureHome.mock.restore();
    syncBuiltinESMExports();
    if (previous === undefined) delete process.env.PATH; else process.env.PATH = previous;
  });
  process.env.PATH = join(root, "path");
  const found = (await discoverCodexExecutables({ desktopPaths: [] })).filter(p => p.startsWith(root + sep));
  assert.deepEqual(found, [stable]);
});

test("Codex isolates member paths, preserves login sources and rebinds managed login links", async (t) => {
  const root = await temporary(t), adapter = new CodexAdapter(), harnessDir = join(root, "member");
  const cli = await appServer(root, 'console.error("Logged in using ChatGPT");');
  assert.deepEqual(await adapter.loginStatus({ installation: { ...installation, entryPath: cli }, environment: { configDir: root, env: { PATH: "" } } }),
    { state: "logged-in" });
  const native = await adapter.resolveLocation({ installation });
  assert.deepEqual(native, { nativeDir: join(homedir(), ".codex"), environment: { env: { HOME: homedir() } } });
  const member = await adapter.resolveLocation({ installation, harnessDir });
  assert.deepEqual([member.nativeDir, member.environment.configDir], [native.nativeDir, undefined]);
  assert.deepEqual(member.environment.env, { HOME: homedir(), TMPDIR: join(harnessDir, "tmp") });
  const isolated = await adapter.resolveLocation({ installation, harnessDir, nativeExtensions: false });
  assert.deepEqual([isolated.environment.configDir, isolated.environment.env?.CODEX_HOME], [harnessDir, harnessDir]);
  const nativeDir = join(root, "native"), independent = join(root, "independent");
  const managed = await adapter.resolveLocation({ installation, harnessDir, identityProfileDir: independent });
  assert.deepEqual([managed.environment.accountDir, managed.environment.accountWritableFiles], [independent, ["auth.json", "auth.lock"]]);
  const ownLogin = join(independent, "auth.json"), auth = join(harnessDir, "auth.json"), lock = join(harnessDir, "auth.lock");
  await mkdir(independent);
  await writeFile(ownLogin, "member-login");
  await adapter.shareLogin({ nativeDir, harnessDir: independent });
  await assert.rejects(lstat(nativeDir), { code: "ENOENT" });
  await mkdir(nativeDir);
  await writeFile(join(nativeDir, "auth.json"), "native-login");
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = nativeDir;
  t.after(() => { if (previous === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previous; });
  const skill = join(nativeDir, "skills", "fixture");
  await mkdir(skill, { recursive: true }); await writeFile(join(skill, "SKILL.md"), "fixture");
  await writeFile(join(nativeDir, "config.toml"),
    '[mcp_servers."fixture"]\ncommand = "echo"\nargs = [\n "one", # comment\n "two"\n]\n[mcp_servers.fixture.env]\nAPI_KEY = "fixture"\n' +
    '[mcp_servers.hikoo-group-chat]\ncommand = "echo"\n[mcp_servers.remote]\nurl = "https://example.invalid/mcp"\n' +
    '[mcp_servers.remote.env_http_headers]\n"X-Auth" = "FIXTURE_TOKEN"\n');
  const assets = await adapter.discoverNativeAssets();
  assert.deepEqual([assets.skills[0].name, assets.mcps.map(item => [item.name, item.config])],
    ["fixture", [["fixture", { command: "echo", args: ["one", "two"], env: { API_KEY: "fixture" } }],
      ["remote", { url: "https://example.invalid/mcp", env_http_headers: { "X-Auth": "FIXTURE_TOKEN" } }]]]);
  await adapter.shareLogin({ nativeDir, harnessDir: independent });
  assert.equal(await readFile(ownLogin, "utf8"), "member-login");
  const share = () => adapter.shareLogin({ nativeDir, harnessDir });
  await share();
  for (const file of [auth, lock]) assert.ok((await lstat(file)).isSymbolicLink());
  await assert.rejects(lstat(join(nativeDir, "auth.lock")), { code: "ENOENT" });
  const refreshed = join(nativeDir, "next.json");
  await writeFile(refreshed, "refreshed-login");
  await rename(refreshed, join(nativeDir, "auth.json"));
  await rm(lock);
  await share();
  assert.ok((await lstat(lock)).isSymbolicLink());
  assert.equal(await readFile(auth, "utf8"), "refreshed-login");
  for (const identityProfileDir of [independent, nativeDir]) {
    await adapter.shareLogin({ nativeDir, harnessDir, identityProfileDir });
    for (const file of ["auth.json", "auth.lock"])
      assert.equal(await readlink(join(harnessDir, file)), await realpath(join(identityProfileDir, file)));
  }
  assert.equal(await readFile(ownLogin, "utf8"), "member-login");
  await rm(nativeDir, { recursive: true });
  await share();
  assert.ok((await lstat(auth)).isSymbolicLink());
});

test("Codex approves MCP requests only for configured servers", { timeout: 8_000 }, async (t) => {
  const root = await temporary(t);
  const entryPath = await appServer(root, `
const decisions = {};
const target = { threadId: "thread", turnId: "turn" };
read((msg) => {
  if (msg.method === "thread/start" || msg.method === "thread/resume") return reply(msg, { thread: { id: "thread", model: "thread-default" } });
  if (msg.method === "turn/start") {
    reply(msg, { turn: { id: "turn", status: "inProgress" } });
    notify("turn/started", target);
    notify("model/rerouted", { ...target, threadId: "other", toModel: "unrelated" });
    notify("model/rerouted", { ...target, turnId: "other", toModel: "stale" });
    if (msg.params.input[0].text === "try again")
      notify("thread/tokenUsage/updated", { ...target, tokenUsage: { model: "metered", last: { outputTokens: 1 } } });
    if (msg.params.input[0].text === "reroute")
      notify("model/rerouted", { ...target, toModel: "rerouted" });
    if (msg.params.input[0].text === "fail") {
      return notify("turn/failed", { ...target, error: { message: "Model unavailable" } });
    }
    for (const name of ["hikoo-group-chat", "unknown"]) {
      send({ id: name, method: "mcpServer/elicitation/request", params: { serverName: name,
        _meta: { codex_approval_kind: "mcp_tool_call" } } });
    }
  }
  if (typeof msg.id !== "string" || !msg.result?.action) return;
  decisions[msg.id] = msg.result.action;
  if (Object.keys(decisions).length !== 2) return;
  notify("item/agentMessage/delta", { ...target, delta: JSON.stringify(decisions) });
  notify("turn/completed", { ...target, turn: { id: "turn", status: "completed" } });
});
`);
  const session = await new CodexAdapter().openSession({ entryPath, cwd: root, action: "new",
    environment: { configDir: join(root, "config") }, model: "requested",
    mcpServers: [{ name: "hikoo-group-chat", transport: "stdio", command: process.execPath }] });
  t.after(() => session.close());
  const result = await session.send("run tools");
  assert.deepEqual([result.servedModel, result.observedModel], ["thread-default", undefined]);
  assert.deepEqual(JSON.parse(result.text ?? "{}"), { "hikoo-group-chat": "accept", unknown: "decline" });
  const failed = await session.send("fail");
  assert.equal(failed.error, "Model unavailable");
  assert.deepEqual(await session.status(), { state: "error", nativeSessionId: "thread", reason: failed.error });
  const recovered = await session.send("try again");
  assert.deepEqual([recovered.complete, recovered.observedModel], [true, "metered"]);
  assert.equal((await session.send("reroute")).observedModel, "rerouted");
  assert.equal((await session.status()).state, "idle");
});

test("Codex Desktop queue streams a matched turn without repeating tool or text updates", { timeout: 8_000 }, async (t) => {
  const root = await temporary(t);
  const sessions = join(root, "config", "sessions");
  const rollout = join(sessions, "rollout-test-desktop.jsonl");
  await mkdir(sessions, { recursive: true });
  const usage = { input_tokens: 25, output_tokens: 6 };
  const receipt = (turn_id: string) => [
    { type: "event_msg", payload: { type: "task_started", turn_id } },
    { type: "token_usage_record", payload: { turn_id, thread_id: "desktop", response_id: turn_id + "-reply", usage, turn_token_usage: usage } },
  ];
  await writeFile(rollout, [
    { type: "session_meta", payload: { id: "desktop" } },
    { type: "turn_context", payload: { turn_id: "old", model: "earlier-model" } },
    { type: "turn_context", payload: { turn_id: "queued", model: "actual-queued-model" } },
    ...receipt("queued"),
    { type: "event_msg", payload: { type: "task_complete", turn_id: "queued" } },
    ...receipt("stopped"),
  ].map(row => JSON.stringify(row)).join("\n") + "\n");
  const entryPath = await appServer(root, `
const stateFile = "queued.json";
if (process.argv[2] === "queue") {
  const text = process.argv.find((arg) => arg.startsWith("--message=")).slice("--message=".length);
  fs.writeFileSync(stateFile, JSON.stringify({ text, polls: 0 }));
  process.exit(0);
}
read((msg) => {
  if (msg.method === "thread/resume")
    return send({ id: msg.id, error: { code: -32600, message: "thread already has an active writer" } });
  if (msg.method !== "thread/read") return;
  const turns = [{ id: "old", status: "completed", items: [{ type: "agentMessage", text: "old reply" }] }];
  if (fs.existsSync(stateFile)) {
    const state = JSON.parse(fs.readFileSync(stateFile));
    const stopped = state.text === "stop queued";
    const done = ++state.polls >= 3 && !stopped;
    fs.writeFileSync(stateFile, JSON.stringify(state));
    turns.push({ id: stopped ? "stopped" : "queued", status: done ? "completed" : "interrupted", items: [
      { type: "userMessage", content: [{ type: "text", text: state.text }] },
      { id: "reason", type: "reasoning", summary: ["checking files"] },
      { id: "edit", type: "fileChange", status: done ? "completed" : "inProgress", changes: [{ path: "README.md" }] },
      { id: "search", type: "webSearch", query: "project docs" },
      { id: "reply", type: "agentMessage", text: done ? "desktop-reply" : "desktop-" },
    ] });
  }
  reply(msg, { thread: { id: msg.params.threadId, turns, path: ${JSON.stringify(rollout)} } });
});
`);
  const adapter = new CodexAdapter({ pollIntervalMs: 20 });
  const options = {
    entryPath, cwd: root, action: "resume" as const, nativeSessionId: "desktop",
    environment: { configDir: join(root, "config") },
  };
  const override = await adapter.openSession({ ...options, contextWindowTokens: 1_000_000 });
  try {
    await assert.rejects(override.send("do not enqueue"), { code: "FAILED_PRECONDITION", message: /context window override/ });
    await assert.rejects(readFile(join(root, "queued.json")), { code: "ENOENT" });
  } finally { await override.close(); }
  const session = await adapter.openSession(options);
  t.after(() => session.close());
  const events: HarnessTurnEvent[] = [];
  session.onEvent((event) => events.push(event));
  const text = `hello ${entryPath}`, result = await session.send(text, { attachments: [{ path: entryPath, mimeType: "image/png" }] });
  assert.equal(result.observedModel, "actual-queued-model");
  const metering = (id: string) => ({ source: "codex_native_jsonl_dedup_response_id", responseIds: [id + "-reply"],
    inputTokens: 25, outputTokens: 6 });
  assert.deepEqual(result.turnUsage, metering("queued"));
  assert.equal(result.toolObservable, undefined);
  assert.deepEqual([result.text, JSON.parse(await readFile(join(root, "queued.json"), "utf8")).text], ["desktop-reply", text]);
  assert.deepEqual(events.filter((e) => e.type === "text-delta").map((e) => e.delta), ["desktop-", "reply"]);
  assert.deepEqual(events.filter((e) => e.type === "reasoning-delta").map((e) => e.delta), ["checking files"]);
  const tools = events.filter((e) => e.type === "tool-update");
  assert.deepEqual(tools.filter((e) => e.callId === "edit").map((e) => e.status), ["running", "completed"]);
  assert.deepEqual(tools.filter((e) => e.callId === "search").map((e) => e.input), ["project docs"]);
  const parts = (await session.history!()).messages.flatMap(message => message.parts).filter(part => part.type === "tool");
  assert.deepEqual(parts.map(({ callId, input }) => [callId, input]), [["edit", "README.md"], ["search", "project docs"]]);
  await rm(join(root, "queued.json"));
  const matched = new Promise<void>(resolve => session.onEvent(event => {
    if (event.type === "text-delta" && event.messageId === "stopped") resolve();
  }));
  const sending = assert.rejects(session.send("stop queued", { messageId: "stopped" }), /Codex session is closed/);
  await matched;
  await Promise.all([sending, session.close()]);
  const terminal = events.filter(event => event.type === "turn-failed" || event.type === "session-closed");
  assert.deepEqual(terminal.map(event => [event.type, event.type === "turn-failed" && event.turnUsage]),
    [["turn-failed", metering("stopped")], ["session-closed", false]]);
});

test("Codex MCP channels route only to the matching thread and preserve user config", { timeout: 8_000 }, async (t) => {
  const root = await temporary(t), configDir = join(root, "config"), config = join(configDir, "config.toml");
  await mkdir(configDir);
  await writeFile(config, 'model = "example-model"\n');
  const entryPath = await appServer(root, `read((msg) => {
  if (msg.method === "thread/read") reply(msg, { thread: { id: msg.params.threadId, turns: [] } });
});`);
  const mcp = `
import { JsonRpcPeer, LineTransport } from ${JSON.stringify(import.meta.resolve("@hikoo-core/ai-tide-core"))};
const peer = new JsonRpcPeer(new LineTransport({ input: process.stdin, output: process.stdout }));
peer.onRequest("initialize", () => ({ protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } }));
peer.onRequest("tools/list", () => ({ tools: [{ name: "fixture" }] }));
peer.onRequest("tools/call", async ({ name }) => {
  if (name !== "fixture") await new Promise(resolve => setTimeout(resolve, 40));
  return { content: [{ type: "text", text: process.argv[1] }] };
});`;
  const adapter = new CodexAdapter({ runtimeDir: join(root, "runtime") });
  t.after(() => adapter.dispose());
  const group = "hikoo-group-chat", secretary = "hikoo-secretary", relay = "hikoo-relay";
  const clients = new Map<string, JsonRpcPeer>();
  for (const name of [group, secretary, relay] as const) {
    const session = await adapter.openSession({
      entryPath, cwd: root, action: "resume", nativeSessionId: name, environment: { configDir },
      mcpServers: [{ name, transport: "stdio", command: process.execPath, args: ["--input-type=module", "--eval", mcp, name] }],
    });
    t.after(() => session.close());
    const socket = connect(adapter.mcpHost!.mcpSocketPathFor(name));
    const peer = new JsonRpcPeer(new LineTransport({ input: socket, output: socket, onClose: () => socket.destroy() }));
    t.after(() => peer.close());
    clients.set(name, peer);
    assert.deepEqual(await peer.call("tools/call", { name: "fixture", _meta: { threadId: name } }, 1_000),
      { content: [{ type: "text", text: name }] });
  }
  const call = JsonRpcPeer.prototype.call;
  const clientPeers = new Set(clients.values());
  const toolDeadlines: Array<[unknown, number | undefined]> = [];
  // Scale only the proxy's positive deadlines so the callers still exercise the forwarded result.
  t.mock.method(JsonRpcPeer.prototype, "call", function (this: JsonRpcPeer, method: string, input?: Record<string, unknown>, timeout?: number) {
    if (method !== "tools/call" || clientPeers.has(this)) return call.call(this, method, input, timeout);
    toolDeadlines.push([input?.name, timeout]);
    return call.call(this, method, input, timeout !== undefined && timeout > 0 ? 5 : timeout);
  });
  const groupClient = clients.get(group)!, relayClient = clients.get(relay)!;
  const cross = { name: "ask_user", _meta: { threadId: relay } };
  assert.deepEqual(await groupClient.call("tools/list", cross, 1_000), { tools: [] });
  await assert.rejects(groupClient.call("tools/call", cross, 1_000), /No active Hikoo session/);
  await assert.rejects(relayClient.call("tools/call", { ...cross, name: "slow_tool" }, 1_000), /timed out/);
  assert.deepEqual(await relayClient.call("tools/call", cross, 1_000), { content: [{ type: "text", text: relay }] });
  assert.deepEqual(toolDeadlines, [["slow_tool", 120_000], ["ask_user", 0]]);
  const toml = await readFile(config, "utf8");
  for (const section of ['model = "example-model"', ...[group, secretary, relay].map(name => `[mcp_servers."${name}"]`)])
    assert.ok(toml.includes(section), section);
  const userConfig = "[mcp_servers.'hikoo-relay']\ncommand = 'custom'\n";
  await writeFile(config, userConfig);
  const notified = Promise.all(Array.from(clients.values(), peer => new Promise<void>(done => peer.onNotification("notifications/tools/list_changed", () => done()))));
  assert.deepEqual(await adapter.recover({ action: "reload-mcp", installation, cwd: root, environment: { configDir } }),
    { recovered: true, action: "reload-mcp" });
  await notified;
  const recovered = await readFile(config, "utf8");
  assert.deepEqual([recovered.startsWith(userConfig), recovered.includes('[mcp_servers."hikoo-group-chat"]'),
    recovered.includes('[mcp_servers."hikoo-secretary"]'), recovered.includes('[mcp_servers."hikoo-relay"]')], [true, true, true, false]);
});

test("Codex resume syncs effective permissions and preserves unspecified thread defaults", { timeout: 8_000 }, async (t) => {
  const root = await temporary(t), configFile = join(root, "effective.json");
  const entryPath = await appServer(root, `
let resume;
const target = { threadId: "thread", turnId: "turn" };
read((msg) => {
  if (msg.method === "thread/read" || msg.method === "thread/resume") {
    if (msg.method === "thread/resume") resume = msg.params;
    return reply(msg, { thread: { id: msg.params.threadId, turns: [] } });
  }
  if (msg.method === "config/read") {
    const config = JSON.parse(fs.readFileSync(${JSON.stringify(configFile)}, "utf8"));
    if (!config) return send({ id: msg.id, error: { code: -32601, message: "Method not found" } });
    return reply(msg, config);
  }
  if (msg.method === "turn/start") {
    reply(msg, { turn: { id: "turn", status: "inProgress" } });
    notify("item/agentMessage/delta", { ...target, delta: JSON.stringify(resume) });
    notify("turn/completed", { ...target, turn: { id: "turn", status: "completed" } });
  }
});
`);
  const session = await new CodexAdapter().openSession({ entryPath, cwd: root, action: "resume",
    nativeSessionId: "thread", environment: { configDir: join(root, "config") } });
  t.after(() => session.close());
  const named = { default_permissions: ":read-only" }, sandbox = { sandbox_mode: "workspace-write" };
  const granular = { granular: { sandbox_approval: true, rules: true, skill_approval: false, request_permissions: false, mcp_elicitations: false } };
  const layer = (type: string, config: object, disabledReason?: string) => ({ name: { type }, config, disabledReason });
  const cases = [
    { name: "explicit", config: { approval_policy: "never", sandbox_mode: "danger-full-access" }, expected: { approvalPolicy: "never", sandbox: "danger-full-access" } },
    { name: "unset", config: { approval_policy: null, sandbox_mode: null } },
    { name: "RPC unavailable", config: null },
    { name: "project named permissions win", config: { ...named, ...sandbox, approval_policy: "on-request" },
      layers: [layer("project", named), layer("user", sandbox)], expected: { approvalPolicy: "on-request" } },
    { name: "project sandbox wins", config: { ...named, sandbox_mode: "danger-full-access" },
      layers: [layer("project", { sandbox_mode: "danger-full-access" }), layer("user", named)], expected: { sandbox: "danger-full-access" } },
    { name: "same layer and granular approval", config: { ...named, ...sandbox, approval_policy: granular },
      layers: [layer("project", { ...named, ...sandbox })], expected: { config: { approval_policy: granular } } },
    { name: "disabled project", config: { sandbox_mode: "read-only" },
      layers: [layer("project", named, "untrusted project"), layer("user", { sandbox_mode: "read-only" })], expected: { sandbox: "read-only" } },
  ];
  for (const { name, config, layers, expected } of cases) {
    await writeFile(configFile, JSON.stringify(config ? { config, layers } : null));
    const actual = JSON.parse((await session.send(name)).text ?? "");
    const permissionFields = Object.fromEntries(["approvalPolicy", "sandbox", "config"]
      .filter(key => Object.hasOwn(actual, key)).map(key => [key, actual[key]]));
    assert.deepEqual(permissionFields, expected ?? {}, name);
  }
});

test("Codex disables Desktop launch when an installed CLI fails version probing", { skip: process.platform !== "darwin" }, async t => {
  const entry = join(await temporary(t), "codex");
  await writeFile(entry, `#!${process.execPath}\nconsole.log("invalid version");\n`, { mode: 0o755 });
  const codex = new CodexAdapter({ hasDesktopApp: async () => true });
  const probe = await codex.probe(entry);
  assert.deepEqual([probe.available, probe.reason, probe.capabilities?.openDesktop], [false, "VERSION_NOT_RECOGNIZED", false]);
});

test("Codex probes each app-bundled CLI against its own bundle", { skip: process.platform !== "darwin" }, async t => {
  const root = await realpath(await temporary(t));
  const fakeHome = t.mock.method(createRequire(import.meta.url)("node:os"), "homedir", () => root);
  syncBuiltinESMExports();
  t.after(() => { fakeHome.mock.restore(); syncBuiltinESMExports(); });
  const adapter = new CodexAdapter();
  const app = async (name: string, bundleId: string) => {
    const bundle = join(root, "Applications", name);
    const cli = join(bundle, adapter.capabilities.appBundleEntries![0]);
    const gui = join(bundle, "Contents", "MacOS", "desktop");
    await Promise.all([mkdir(dirname(cli), { recursive: true }), mkdir(dirname(gui), { recursive: true })]);
    await writeFile(cli, `#!${process.execPath}\nconsole.log("codex-cli 0.175.0");\n`, { mode: 0o755 });
    await writeFile(gui, "", { mode: 0o755 });
    await writeFile(join(bundle, "Contents", "Info.plist"), '<plist version="1.0"><dict><key>CFBundleIdentifier</key>' +
      '<string>' + bundleId + '</string><key>CFBundleExecutable</key><string>desktop</string></dict></plist>');
    return cli;
  };
  const codex = await adapter.probe(await app("Codex.app", "com.openai.codex"));
  const chatgpt = await adapter.probe(await app("ChatGPT.app", "com.openai.chat"));
  const standalone = join(root, "bin", "codex");
  await mkdir(dirname(standalone));
  await writeFile(standalone, `#!${process.execPath}\nconsole.log("codex-cli 0.175.0");\n`, { mode: 0o755 });
  assert.deepEqual([codex.available, codex.kind, codex.capabilities?.openDesktop], [true, "cli", true]);
  assert.equal((await adapter.probe(standalone)).capabilities?.openDesktop, true);
  assert.deepEqual([chatgpt.available, chatgpt.kind, chatgpt.displayName, chatgpt.capabilities?.openDesktop],
    [true, "cli", "Codex (ChatGPT.app)", false]);
});

test("Codex selects an executable bundled CLI and opens a custom app", {
  // Windows lacks macOS app bundles and ignores POSIX X_OK execute bits.
  skip: process.platform === "win32",
}, async t => {
  const root = await temporary(t), app = join(root, "Custom Volume", "Codex.app"), marker = join(root, "gui-ran");
  const launches = join(root, "desktop-launches.jsonl");
  const open: unknown[] = [];
  const codex = new CodexAdapter({ runDesktopProcess: (command, args, opts) => {
    if (command !== "/usr/bin/open") return runProcess(command, args, opts);
    open.push({ command, args, cwd: opts?.cwd });
    return runProcess(process.execPath, ["-e", ""], opts);
  } });
  const [nested, bundled] = codex.capabilities.appBundleEntries!.map(entry => join(app, entry));
  const gui = join(app, "Contents", "MacOS", "codex");
  for (const path of [nested, gui]) await mkdir(dirname(path), { recursive: true });
  await writeFile(gui, `#!${process.execPath}\nrequire("node:fs").appendFileSync(${JSON.stringify(marker)}, "called\\n");\n`, { mode: 0o755 });
  const guiOnly = await codex.probe(app);
  assert.deepEqual([guiOnly.available, guiOnly.reason], [false, "ENTRY_NOT_EXECUTABLE"]);
  assert.deepEqual([guiOnly.capabilities?.openTui, guiOnly.capabilities?.identityLogin, guiOnly.capabilities?.supportedModelProtocols],
    [false, false, []]);
  await writeFile(nested, "", { mode: 0o644 });
  await writeFile(bundled, `#!${process.execPath}
if (process.argv[2] === "app") require("node:fs").appendFileSync(${JSON.stringify(launches)}, JSON.stringify(process.argv.slice(2)) + "\\n");
else console.log("codex-cli 0.175.0");\n`, { mode: 0o755 });
  const probe = await codex.probe(app), launch = await codex.prepareLaunch({ entryPath: app, cwd: root, action: "new" });
  assert.deepEqual([probe.available, probe.version, probe.entryPath, launch.command], [true, "0.175.0", bundled, bundled]);
  assert.equal(probe.displayName, "Codex (Codex.app)");
  const cliOnly = await new CodexAdapter({ hasDesktopApp: async () => false }).probe(bundled);
  assert.deepEqual(cliOnly.capabilities, { openTui: true, tuiResume: true, openDesktop: false, openDesktopDirectory: false });
  await assert.rejects(lstat(marker), { code: "ENOENT" });
  if (!codex.capabilities.openDesktop) return;
  const options = { cwd: root, installation: { ...probe, entryPath: app }, environment: { configDir: root, env: { HOME: root } } };
  const plist = (executable: string) => '<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.openai.codex</string>' +
    `<key>CFBundleExecutable</key><string>${executable}</string></dict></plist>`;
  await writeFile(join(app, "Contents", "Info.plist"), plist("missing"));
  // Launching a bundled CLI uses the selected bundle's desktop capability.
  await codex.openDesktop({ ...options, openDirectory: false }).catch(error => assert.equal(error.details?.code, "DESKTOP_APP_NOT_INSTALLED"));
  assert.ok(!open.some(call => (call as { args: string[] }).args[1] === app));
  open.length = 0;
  await writeFile(join(app, "Contents", "Info.plist"), plist("codex"));
  assert.deepEqual((await codex.probe(app)).capabilities, { openTui: true, tuiResume: true, openDesktop: true, openDesktopDirectory: true });
  assert.deepEqual(await codex.openDesktop(options), { opened: true });
  assert.deepEqual(await codex.openDesktop({ ...options, openDirectory: false }), { opened: true });
  assert.deepEqual((await readFile(launches, "utf8")).trim().split("\n").map(line => JSON.parse(line)), [["app", root]]);
  assert.deepEqual(open, [{ command: "/usr/bin/open", args: ["-a", app], cwd: undefined }]);
  const homeLookup = new CodexAdapter({ hasDesktopApp: async home => home === root, quitDesktopApp: async () => true,
    runDesktopProcess: (_command, _args, opts) => runProcess(process.execPath, ["-e", ""], opts) });
  assert.deepEqual(await homeLookup.openDesktop({ ...options, openDirectory: false }), { opened: true });
  assert.deepEqual(await homeLookup.recover({ ...options, action: "reopen-desktop" }), { recovered: true, action: "reopen-desktop" });
});
