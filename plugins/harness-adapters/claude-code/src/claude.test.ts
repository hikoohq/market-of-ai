import * as assert from "node:assert/strict";
import { promises as filesystem } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { basename, delimiter, dirname, join, sep } from "node:path";
import { test, type TestContext } from "node:test";
import type { HarnessInstallation } from "@hikoo-core/ai-law-contracts";
import { ClaudeCodeAdapter, parseClaudeModels } from "./index.js";
import { discoverClaudeExecutables } from "./location.js";
import { buildClaudeEnv, prepareSessionArtifacts } from "./artifacts.js";
import { claudeContextWindow, extractClaudeModelWindows, extractClaudeUsage, preserveClaudeHistory, restoreClaudeHistory } from "./transcript.js";

const readText = (path: string) => readFile(path, "utf8");
const absent = (path: string) => assert.rejects(lstat(path), { code: "ENOENT" });
const flag = (args: string[], name: string) => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
async function temporary(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "hikoo-claude-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("W2-31 Claude mounts frozen skills through Windows copy fallback in headless and TUI launches", { skip: process.platform === "win32" }, async t => {
  const root = await realpath(await temporary(t)), cwd = join(root, "Users Test User", "技能配置");
  const dirPath = join(cwd, "frozen skill"), entryFile = join(dirPath, "SKILL.md");
  await mkdir(dirPath, { recursive: true });
  await writeFile(entryFile, "# Frozen\n");
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { value: "win32" });
  const attempts: string[] = [];
  t.mock.method(filesystem, "symlink", async (_source: string, _target: string, type: string) => {
    attempts.push(type);
    throw Object.assign(new Error("Fixture refuses directory links"), { code: "EPERM" });
  });
  syncBuiltinESMExports();
  t.after(() => { Object.defineProperty(process, "platform", platform); t.mock.restoreAll(); syncBuiltinESMExports(); });
  const options = { entryPath: process.execPath, cwd, action: "new" as const, skills: [{ name: "fixture", dirPath, entryFile }],
    environment: { configDir: cwd, env: { HIKOO_SANDBOX_TMP_ROOT: root, TMPDIR: root } } };
  const adapter = new ClaudeCodeAdapter();
  try {
    const artifacts = await prepareSessionArtifacts(options);
    try { assert.equal(await readText(join(artifacts.pluginDir!, "skills", "fixture", "SKILL.md")), "# Frozen\n"); }
    finally { await rm(artifacts.tempDir, { recursive: true, force: true }); }
    const tui = await adapter.prepareTuiLaunch({ options, sandboxTempRoot: root });
    const plugin = flag(tui.args, "--plugin-dir")!;
    try { assert.equal(await readText(join(plugin, "skills", "fixture", "SKILL.md")), "# Frozen\n"); }
    finally { await tui.cleanup?.(); }
    await absent(plugin);
    assert.deepEqual(attempts, ["junction", "junction"]);
    assert.equal(await readText(entryFile), "# Frozen\n");
  } finally { t.diagnostic("Claude mount attempts " + JSON.stringify(attempts)); }
});

test("Claude launch plans use the same managed gateway base and keep the key outside settings", async t => {
  const cwd = await temporary(t), adapter = new ClaudeCodeAdapter();
  const base = "https://gateway.example.invalid/g/test";
  const options = { entryPath: process.execPath, cwd, action: "new" as const, environment: { homeDir: cwd },
    modelEndpoint: { baseUrl: base + "/v1/", apiKey: "fixture-private-key", protocol: "anthropic-messages" as const } };
  const headless = await adapter.prepareLaunch(options);
  const tui = await adapter.prepareTuiLaunch({ options, sandboxTempRoot: cwd });
  try {
    assert.equal(tui.env.ANTHROPIC_BASE_URL, base);
    assert.equal(tui.env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST, "1");
    const settings = await readText(flag(tui.args, "--settings")!);
    assert.deepEqual(JSON.parse(settings).env, { ANTHROPIC_BASE_URL: base, ANTHROPIC_AUTH_TOKEN: "" });
    assert.deepEqual(JSON.parse(flag(headless.args, "--settings")!).env, JSON.parse(settings).env);
    assert.doesNotMatch(settings, /fixture-private-key/);
  } finally {
    await tui.cleanup?.();
  }
});

test("Claude reuses an empty resumed UUID as a new session and resumes saved account transcripts", async t => {
  const cwd = await temporary(t), adapter = new ClaudeCodeAdapter(), nativeSessionId = "12345678-abcd-4321-9876-123456789abc";
  const configDir = join(cwd, "profile"), stateDir = join(cwd, "history");
  const environment = { homeDir: cwd, configDir, stateDir, accountDir: join(cwd, "account") };
  const options = { entryPath: process.execPath, cwd, action: "resume" as const, nativeSessionId, environment };
  const empty = await adapter.prepareLaunch(options);
  assert.equal(flag(empty.args, "--session-id"), nativeSessionId);
  assert.equal(flag(empty.args, "--resume"), undefined);
  const alias = await adapter.prepareLaunch({ ...options, nativeSessionId: "missing-alias" });
  assert.match(flag(alias.args, "--session-id") ?? "", /^[\da-f-]{36}$/i);
  const emptyTui = await adapter.prepareTuiLaunch({ options });
  assert.equal(flag(emptyTui.args, "--session-id"), nativeSessionId);

  const project = join("projects", "sample"), filename = nativeSessionId + ".jsonl";
  await mkdir(join(stateDir, project), { recursive: true });
  await writeFile(join(stateDir, project, filename), "{}\n");
  const saved = await adapter.prepareLaunch(options);
  assert.equal(flag(saved.args, "--resume"), nativeSessionId);
  assert.equal(flag(saved.args, "--session-id"), undefined);
  const savedTui = await adapter.prepareTuiLaunch({ options });
  assert.equal(flag(savedTui.args, "--resume"), nativeSessionId);
  assert.equal(await readFile(join(configDir, project, filename), "utf8"), "{}\n");
});

test("an interrupted Claude result preserves the text already streamed", async t => {
  const cwd = await temporary(t), entryPath = join(cwd, "interrupted-cli");
  await writeFile(entryPath, `#!${process.execPath}
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const frame = JSON.parse(line);
  if (frame.type !== "user") return;
  if (frame.message.content[0].text === "Begin") {
    console.log(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Partial " } } }));
    console.log(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "reply" } } }));
  }
  console.log(JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true,
    terminal_reason: "aborted_by_user", session_id: frame.session_id, result: "Turn interrupted." }));
});
`, { mode: 0o755 });
  const session = await new ClaudeCodeAdapter().openSession({ entryPath, cwd, action: "new", environment: { configDir: cwd, homeDir: cwd } });
  try {
    const { complete, error, text } = await session.send("Begin");
    assert.deepEqual({ complete, error, text }, { complete: false, error: "Turn interrupted.", text: "Partial reply" });
    assert.equal((await session.send("Interrupt before streaming")).text, undefined);
  } finally { await session.close(); }
});

test("Claude forwards a discovered skill in stream-json user content", async t => {
  const cwd = await temporary(t), adapter = new ClaudeCodeAdapter();
  const entryPath = join(cwd, "stream-fixture");
  await writeFile(entryPath, `#!${process.execPath}
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const frame = JSON.parse(line);
  if (frame.type !== "user") return;
  console.log(JSON.stringify({ type: "system", subtype: "init", session_id: frame.session_id,
    slash_commands: ["/compact", "COMPACT", "project:check", "bad/name"], skills: ["PROJECT:CHECK", "hidden"] }));
  console.log(JSON.stringify({ type: "result", subtype: "success", session_id: frame.session_id,
    result: frame.message.content.map(part => part.text).join("") }));
});
`, { mode: 0o755 });
  assert.ok(adapter.capabilities.nativeCommands?.some(command => command.name === "compact" && command.dispatch === "prompt"));
  const session = await adapter.openSession({ entryPath, cwd, action: "new", environment: { configDir: cwd, homeDir: cwd } });
  try {
    const turn = await session.send("/project:check src/changes");
    assert.equal(turn.text, "/project:check src/changes");
    assert.deepEqual((await session.status()).availableCommands, [
      { name: "compact", dispatch: "prompt" },
      { name: "project:check", dispatch: "prompt", source: "skill" },
    ]);
  } finally { await session.close(); }
});

test("Claude checks supported windows for official models and custom gateway aliases", async t => {
  const root = await temporary(t), adapter = new ClaudeCodeAdapter();
  const options = { entryPath: join(root, "claude-fixture"), cwd: root, action: "new" as const,
    environment: { homeDir: root, configDir: root }, model: "claude-opus-4-6" };
  const regular = await adapter.prepareLaunch(options);
  assert.equal(flag(regular.args, "--model"), options.model);
  assert.equal(regular.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, undefined);
  assert.equal(regular.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, undefined);
  const budget = await adapter.prepareLaunch({ ...options, contextWindowTokens: 128_000 });
  assert.equal(flag(budget.args, "--model"), options.model);
  assert.equal(budget.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, "128000");
  const native = await adapter.prepareLaunch({ ...options, contextWindowTokens: 1_000_000 });
  assert.equal(flag(native.args, "--model"), `${options.model}[1m]`);
  assert.equal(native.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, "1000000");
  const endpoint = { protocol: "anthropic-messages" as const, baseUrl: "https://gateway.example", apiKey: "fixture" };
  const gateway = await adapter.prepareLaunch({ ...options, model: "gateway-alias", modelEndpoint: endpoint, contextWindowTokens: 512_000 });
  assert.equal(flag(gateway.args, "--model"), "gateway-alias");
  assert.equal(gateway.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, "512000");
  assert.equal(gateway.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, "512000");
  const gatewayOpus = await adapter.prepareLaunch({ ...options, modelEndpoint: endpoint, contextWindowTokens: 1_000_000 });
  assert.equal(flag(gatewayOpus.args, "--model"), `${options.model}[1m]`);
  assert.equal(gatewayOpus.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, undefined);
  for (const modelEndpoint of [undefined, endpoint]) {
    for (const contextWindowTokens of [256_000, 512_000]) {
      const unsupported = { ...options, modelEndpoint, contextWindowTokens };
      await assert.rejects(adapter.prepareLaunch(unsupported), { code: "NOT_SUPPORTED" });
      await assert.rejects(adapter.openSession(unsupported), { code: "NOT_SUPPORTED" });
      await assert.rejects(adapter.prepareTuiLaunch({ options: unsupported }), { code: "NOT_SUPPORTED" });
    }
  }
  await assert.rejects(adapter.prepareLaunch({ ...options, model: "claude-haiku-4-5-20251001", contextWindowTokens: 1_000_000 }),
    { code: "NOT_SUPPORTED" });
  await assert.rejects(adapter.prepareLaunch({ ...options, model: "claude-3-7-sonnet-20250219", modelEndpoint: endpoint,
    contextWindowTokens: 512_000 }), { code: "NOT_SUPPORTED" });
  await assert.rejects(adapter.prepareLaunch({ ...options, contextWindowTokens: 64_000 }), { code: "NOT_SUPPORTED" });
  const implicit = await adapter.prepareLaunch({ ...options, model: undefined, modelEndpoint: { ...endpoint, defaultModelId: "other" },
    contextWindowTokens: 128_000 });
  assert.equal(flag(implicit.args, "--model"), undefined);
});

test("Claude discovery prefers a stable npm-global entry to versioned installations", { skip: process.platform === "win32" }, async t => {
  const root = await realpath(await temporary(t));
  const latest = join(root, "2.1.30"), older = join(root, "2.1.20"), bin = join(root, ".npm-global", "bin");
  await Promise.all([latest, older, bin].map(path => mkdir(path, { recursive: true })));
  await Promise.all([latest, older].map(path => writeFile(join(path, "claude"), "#!/bin/sh\nexit 0\n", { mode: 0o755 })));
  const stable = join(bin, "claude");
  await symlink(join(latest, "claude"), stable);
  const fixtureHome = t.mock.method(createRequire(import.meta.url)("node:os"), "homedir", () => root);
  syncBuiltinESMExports();
  const previous = process.env.PATH;
  t.after(() => {
    fixtureHome.mock.restore();
    syncBuiltinESMExports();
    if (previous === undefined) delete process.env.PATH; else process.env.PATH = previous;
  });
  process.env.PATH = [latest, older].join(delimiter);
  const found = (await discoverClaudeExecutables()).filter(p => p.startsWith(root + sep));
  assert.deepEqual(found, [stable, join(older, "claude")]);
});

test("Claude probes its desktop-bundled CLI and standalone npm install with a shared config directory", async t => {
  const root = await temporary(t), adapter = new ClaudeCodeAdapter();
  const cli = join(root, ".npm-global", "bin", "claude");
  const app = join(root, "Library", "Application Support", "Claude", "claude-code", "2.1.30", "claude");
  for (const path of [cli, app]) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, `#!${process.execPath}\nconsole.log("2.1.30 (Claude Code)");\n`, { mode: 0o755 });
  }
  const [standalone, bundled] = await Promise.all([adapter.probe(cli), adapter.probe(app)]);
  assert.deepEqual([standalone.displayName, bundled.displayName], ["Claude Code CLI (npm)", "Claude (Claude.app)"]);
  assert.equal(bundled.configDir, standalone.configDir);
  assert.equal(adapter.capabilities.openTui, true);
  await writeFile(app, `#!${process.execPath}\nconsole.log("unknown version");\n`);
  const failed = await adapter.probe(app);
  assert.equal(failed.reason, "VERSION_NOT_RECOGNIZED");
  assert.deepEqual(failed.capabilities, { openTui: false, tuiResume: false, openDesktop: false, identityLogin: false, supportedModelProtocols: [] });
});

test("Claude managed accounts keep MCP files in private system temp and keep CLI temp per identity", async t => {
  const root = await temporary(t), adapter = new ClaudeCodeAdapter();
  const identityProfileDir = join(root, "account"), nativeDir = join(root, "native");
  const profiles = join(root, "workspace", ".hikoo", "harness");
  await Promise.all([identityProfileDir, nativeDir].map(path => mkdir(path)));
  await writeFile(join(identityProfileDir, ".credentials.json"), "fixture");
  await writeFile(join(nativeDir, "settings.json"), "native fixture");
  const installation: HarnessInstallation = { targetId: "claude-code-cli", displayName: "Claude",
    kind: "cli", entryPath: process.execPath, available: true, version: "2.1.330" };
  const files = await Promise.all(["first", "second"].map(async name => {
    const harnessDir = join(profiles, name);
    await adapter.shareLogin({ nativeDir, harnessDir, identityProfileDir });
    const { environment } = await adapter.resolveLocation({ installation, harnessDir, identityProfileDir });
    const cliTmp = join(harnessDir, "tmp");
    const options = { environment, entryPath: process.execPath, cwd: root, action: "new" as const, systemPrompt: name,
      mcpServers: [{ name: "fixture", transport: "stdio" as const, command: process.execPath, env: { FIXTURE_KEY: name } }] };
    const result = await prepareSessionArtifacts(options);
    t.after(() => rm(result.tempDir, { recursive: true, force: true }));
    assert.deepEqual([environment.env?.CLAUDE_CONFIG_DIR, buildClaudeEnv(options).TMPDIR], [identityProfileDir, cliTmp]);
    assert.equal(dirname(await realpath(result.mcpConfigPath!)), await realpath(result.tempDir));
    assert.equal(dirname(await realpath(result.tempDir)), join(await realpath(tmpdir()), "hikoo-claude-sessions"));
    assert.equal(JSON.parse(await readText(result.mcpConfigPath!)).mcpServers.fixture.env.FIXTURE_KEY, name);
    assert.deepEqual(await readdir(cliTmp), []);
    return result.tempDir;
  }));
  assert.notEqual(files[0], files[1]);
  assert.deepEqual(await readdir(identityProfileDir), [".credentials.json"]);
  const project = join(identityProfileDir, "projects", "fixture"), historyDir = join(profiles, "first");
  const file = join(project, "fixture.jsonl"), transcript = JSON.stringify({ type: "user", message: { content: "offline fixture" } });
  await mkdir(project, { recursive: true });
  await writeFile(file, transcript);
  await preserveClaudeHistory(identityProfileDir, historyDir, "fixture", true);
  await absent(project);
  assert.equal(await restoreClaudeHistory(identityProfileDir, historyDir, "fixture"), true);
  assert.equal(await readText(file), transcript);
  await rm(file);
  await writeFile(file, JSON.stringify({ type: "user", message: { content: "stale account fixture" } }));
  const history = await adapter.readHistory({ entryPath: process.execPath, nativeSessionId: "fixture",
    environment: { configDir: identityProfileDir, stateDir: historyDir } });
  assert.deepEqual(history.messages[0].parts, [{ type: "text", text: "offline fixture" }]);
});

test("Claude hides legacy usage-only sessions without dropping conversations or consuming the list limit", async t => {
  const home = await realpath(await temporary(t)), adapter = new ClaudeCodeAdapter();
  const project = join(home, ".claude", "projects", "fixture"), cwd = join(home, "repo");
  await mkdir(project, { recursive: true });
  const user = (content: unknown) => ({ type: "user", cwd, message: { content } });
  const usage = user("<command-name>/usage</command-name>\n<command-message>usage</command-message>\n<command-args></command-args>");
  const caveat = user("<local-command-caveat>Generated by the CLI.</local-command-caveat>");
  const output = user("<local-command-stdout>50% remaining</local-command-stdout>");
  const fixtures = [
    ["beyond-list-window", [usage, { type: "file-history-snapshot", data: "x".repeat(512 * 1024) }, user("Outside the list window")]],
    ["mixed", [caveat, usage, { type: "file-history-snapshot", data: "x".repeat(300 * 1024) }, user("Review /usage behavior")]],
    ["other-command", [usage, user([{ type: "text", text:
      "<command-name>/review</command-name>\n<command-message>review</command-message>\n<command-args>src/Foo.ts</command-args>",
    }])]],
    ["image-chat", [usage, user([{ type: "image", source: { type: "base64", data: "fixture" } }])]],
    ["plain-probe", [user([{ type: "text", text: "/usage" }])]],
    ["wrapped-probe", [caveat, usage, output, { type: "assistant", message: { model: "<synthetic>", content: "No response requested." } }]],
  ] as const;
  for (const [index, [id, rows]] of fixtures.entries()) {
    const path = join(project, id + ".jsonl"), time = new Date(1_700_000_000_000 + index * 1000);
    await writeFile(path, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
    await utimes(path, time, time);
  }
  const options = { entryPath: process.execPath, environment: { env: { HOME: home } }, cwd };
  const sessions = await adapter.listNativeSessions({ ...options, limit: 3 });
  assert.deepEqual(sessions.map(({ nativeSessionId, title }) => [nativeSessionId, title]),
    [["image-chat", undefined], ["other-command", undefined], ["mixed", "Review /usage behavior"]]);
  assert.deepEqual((await adapter.listNativeSessions({ ...options, limit: 1 })).map(row => row.nativeSessionId), ["image-chat"]);
  assert.deepEqual((await adapter.listNativeSessions({ ...options, limit: 4 })).map(({ nativeSessionId, title }) => [nativeSessionId, title]),
    [...sessions.map(({ nativeSessionId, title }) => [nativeSessionId, title]), ["beyond-list-window", undefined]]);
  assert.equal((await readdir(project)).length, fixtures.length);
  const { messages } = await adapter.readHistory({ ...options, nativeSessionId: "other-command" });
  assert.deepEqual(messages.flatMap(message => message.parts), [{ type: "text", text: "/review src/Foo.ts" }]);
});

test("Claude history and session titles distinguish local command records from inline tags in dialogue", async t => {
  const configDir = await realpath(await temporary(t)), adapter = new ClaudeCodeAdapter();
  const project = join(configDir, "projects", "fixture"), nativeSessionId = "chat";
  const cwd = join(configDir, "repo"), prompt = "请解释 <command-name>/compact</command-name>。";
  const reply = "<command-name>/compact</command-name> is an example of <command-message>markup</command-message>.";
  await mkdir(project, { recursive: true });
  const entries = [
    { type: "user", uuid: "caveat", message: { content: "<local-command-caveat>Internal CLI notice.\nIgnore it.</local-command-caveat>" } },
    { type: "user", uuid: "prompt", cwd, message: { content: [
      { type: "text", text: "<command-name>/usage</command-name>\n<command-message>usage</command-message>\n<command-args>internal flags</command-args>" },
      { type: "text", text: "<local-command-caveat>Internal notice.</local-command-caveat>\n" + prompt },
    ] } },
    { type: "user", uuid: "review", message: { content: [
      "<local-command-caveat>Generated by the CLI.</local-command-caveat>",
      "<command-name>/review</command-name>",
      "<command-message>review</command-message>",
      "<command-args>src/Foo.ts</command-args>",
    ].join("\n") } },
    { type: "user", uuid: "stdout", message: { content: "<local-command-stdout>\nReview complete.\n</local-command-stdout>" } },
    { type: "user", uuid: "stderr", message: { content: "<local-command-stderr>Skipped one file.</local-command-stderr>" } },
    { type: "assistant", uuid: "reply", message: { content: reply } },
  ];
  await writeFile(join(project, nativeSessionId + ".jsonl"), entries.map(entry => JSON.stringify(entry)).join("\n"));
  const options = { entryPath: process.execPath, environment: { configDir }, cwd };
  assert.deepEqual((await adapter.listNativeSessions(options)).map(row => row.title), [prompt]);
  const { messages } = await adapter.readHistory({ ...options, nativeSessionId });
  assert.deepEqual(messages.map(({ id, parts }) => [id, parts]), [
    ["prompt", [{ type: "text", text: prompt }]],
    ["review", [{ type: "text", text: "/review src/Foo.ts" }]],
    ["stdout", [{ type: "text", text: "Review complete." }]],
    ["stderr", [{ type: "text", text: "Skipped one file." }]],
    ["reply", [{ type: "text", text: reply }]],
  ]);
});

test("W4-35 Claude history retains pure attachments and preserves mixed parts without embedded bytes", async t => {
  const configDir = await realpath(await temporary(t)), adapter = new ClaudeCodeAdapter();
  const project = join(configDir, "projects", "fixture"), nativeSessionId = "attachments";
  await mkdir(project, { recursive: true });
  const timestamp = "2026-01-01T00:00:00.000Z", data = Buffer.from("private fixture bytes").toString("base64");
  const image = { type: "image", source: { type: "base64", media_type: "image/png", data } };
  const doc = { type: "document", title: "spec.pdf", source: { type: "base64", media_type: "application/pdf", data } };
  const user = (uuid: string, content: unknown) => ({ uuid, type: "user", timestamp, message: { content } });
  const entries = [user("image", [image]), user("mixed", [{ type: "text", text: "Check this" }, image]),
    user("pdf", [doc]), user("empty", ""), user("usage", "<command-name>/usage</command-name>")];
  await writeFile(join(project, `${nativeSessionId}.jsonl`), entries.map(row => JSON.stringify(row)).join("\n"));
  const { messages } = await adapter.readHistory({ entryPath: process.execPath, nativeSessionId, environment: { configDir } });
  const imagePart = { type: "file", mimeType: "image/png" };
  assert.deepEqual(messages.map(({ id, role, createdAt, parts }) => [id, role, createdAt, parts]), [
    ["image", "user", timestamp, [imagePart]],
    ["mixed", "user", timestamp, [{ type: "text", text: "Check this" }, imagePart]],
    ["pdf", "user", timestamp, [{ type: "file", filename: "spec.pdf", mimeType: "application/pdf" }]],
  ]);
  assert.ok(!JSON.stringify(messages).includes(data));
});

test("BEAR-L1 Claude history lists an attachment conversation alongside filtered usage-only records", async t => {
  const configDir = await realpath(await temporary(t)), adapter = new ClaudeCodeAdapter();
  const project = join(configDir, "projects", "fixture");
  await mkdir(project, { recursive: true });
  const user = (content: unknown) => JSON.stringify({ type: "user", message: { content } });
  const usage = user("<command-name>/usage</command-name>");
  await writeFile(join(project, "usage-only.jsonl"), usage + "\n");
  const image = { type: "image", source: { type: "base64", media_type: "image/png", data: "AA==" } };
  await writeFile(join(project, "attachment.jsonl"), usage + "\n" + user([image]) + "\n");
  const listed = await adapter.listNativeSessions({ entryPath: process.execPath, environment: { configDir } });
  assert.deepEqual(listed.map(row => row.nativeSessionId), ["attachment"]);
});

test("Claude refuses a linked workspace materials directory before modifying its target", async t => {
  const root = await realpath(await temporary(t));
  const managed = join(root, "managed"), outside = join(root, "outside");
  await mkdir(managed);
  await mkdir(outside, { mode: 0o755 });
  await writeFile(join(outside, "retain"), "untouched");
  await symlink(outside, join(managed, "hikoo-claude-sessions"));
  const before = await lstat(outside);
  await assert.rejects(prepareSessionArtifacts({ action: "new", entryPath: process.execPath, cwd: root,
    environment: { env: { TMPDIR: managed, HIKOO_SANDBOX_TMP_ROOT: managed } } }), { code: "FAILED_PRECONDITION" });
  const after = await lstat(outside);
  assert.deepEqual([after.mode, after.mtimeMs, await readText(join(outside, "retain"))], [before.mode, before.mtimeMs, "untouched"]);
});
test("Claude isolates login and extensions and incrementally reads usage without editing the archive", async (t) => {
  const cwd = await temporary(t), adapter = new ClaudeCodeAdapter();
  const userHome = t.mock.method(createRequire(import.meta.url)("node:os"), "homedir", () => cwd);
  syncBuiltinESMExports();
  t.after(() => { userHome.mock.restore(); syncBuiltinESMExports(); });
  const [nativeDir, harnessDir, sharedDir] = ["native", "member", "shared"].map(name => join(cwd, name));
  const installation: HarnessInstallation = { targetId: "claude-code-cli", displayName: "Claude", kind: "cli",
    entryPath: join(cwd, "claude"), available: true, version: "2.1.330" };
  assert.equal((await adapter.resolveLocation({ installation })).nativeDir, process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"));
  assert.equal((await adapter.resolveLocation({ installation, harnessDir })).environment.env?.CLAUDE_CONFIG_DIR, harnessDir);
  const projects = join(nativeDir, "projects"), path = join(projects, "fixture.jsonl"), skill = join(nativeDir, "plugins", "fixture", "skills", "one");
  const settings = JSON.stringify({ mcpServers: { local: { command: "fixture" }, "hikoo-group-chat": { command: "fixture" } } });
  const share = (dir: string, nativeExtensions = true) => adapter.shareLogin({ nativeDir, harnessDir: dir, nativeExtensions });
  await Promise.all([harnessDir, projects, skill, join(nativeDir, "commands"), join(cwd, "team-commands")].map(dir => mkdir(dir, { recursive: true })));
  await Promise.all([writeFile(join(nativeDir, "settings.json"), '{"env":{"ANTHROPIC_API_KEY":"demo"}}'),
    writeFile(join(nativeDir, ".credentials.json"), "fixture-login")]);
  await share(sharedDir);
  assert.ok((await lstat(join(sharedDir, "settings.json"))).isSymbolicLink());
  await writeFile(join(harnessDir, "settings.json"), '{"independent":true}');
  await symlink("../team-commands", join(harnessDir, "commands"));
  await share(harnessDir);
  await share(harnessDir, false);
  assert.deepEqual([await readText(join(harnessDir, "settings.json")), await readlink(join(harnessDir, "commands"))],
    ['{"independent":true}', "../team-commands"]);
  for (const [key, value] of Object.entries({ HOME: cwd, CLAUDE_CONFIG_DIR: nativeDir, HIKOO_NATIVE_CLAUDE_DIR: projects })) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  await Promise.all([writeFile(join(skill, "SKILL.md"), "fixture"), writeFile(join(nativeDir, "settings.json"), settings)]);
  const { skills, mcps } = await adapter.discoverNativeAssets();
  assert.deepEqual([skills.map(item => item.origin), mcps.map(item => item.name)], [["plugin"], ["local"]]);
  assert.ok((await lstat(join(sharedDir, "commands"))).isSymbolicLink());
  await share(sharedDir, false);
  for (const name of ["settings.json", "commands", "plugins"]) await absent(join(sharedDir, name));
  assert.deepEqual([await readText(join(sharedDir, ".credentials.json")), await readText(join(nativeDir, "settings.json"))], ["fixture-login", settings]);
  const timestamp = new Date().toISOString(), archive = JSON.stringify({ type: "assistant", timestamp, cwd, message: { id: "reply", model: "sonnet",
    usage: { input_tokens: 10, output_tokens: 7, cache_read_input_tokens: 5, cache_creation: { ephemeral_5m_input_tokens: 2, ephemeral_1h_input_tokens: 3 },
      output_tokens_details: { thinking_tokens: 3 } } } }) + "\n";
  await writeFile(path, archive + archive);
  const { parserVersion, scannedFiles: [file] } = await adapter.readUsage({ since: Date.parse(timestamp) });
  assert.deepEqual(file.records.map(({ id, ...row }) => { assert.ok(id); return row; }), [{ responseId: "reply", nativeSessionId: basename(path, ".jsonl"), ts: timestamp, model: "sonnet", workspacePath: cwd,
    freshInputTokens: 10, outputTokens: 7, reasoningTokens: 3, cacheReadTokens: 5, cacheWriteTokens: 5 }]);
  const known = { mtimeMs: file.mtimeMs, size: file.size };
  const warm = await adapter.readUsage({ knownFiles: { [path]: { ...known, parserVersion } } });
  const previous = await adapter.readUsage({ knownFiles: { [path]: { ...known, parserVersion: 1 } } });
  assert.deepEqual([warm.presentFiles, warm.scannedFiles, await readText(path)], [[path], [], archive + archive]);
  assert.deepEqual(previous.scannedFiles[0]?.records, file.records);
});

test("Claude settings resolve safe user, project, local and worktree modes", async (t) => {
  const root = await temporary(t), repo = join(root, "repo"), configDir = join(root, "config");
  const sub = join(repo, "packages", "app"), worktree = join(root, "wt"), worktreeSub = join(worktree, "sub");
  const gitdir = join(repo, ".git", "worktrees", "wt"), entryPath = join(root, "claude");
  const user = join(configDir, "settings.json"), project = join(repo, ".claude", "settings.json");
  const local = join(repo, ".claude", "settings.local.json"), subLocal = join(sub, ".claude", "settings.local.json");
  await Promise.all([configDir, gitdir, worktreeSub, join(repo, ".claude"), join(sub, ".claude")]
    .map(dir => mkdir(dir, { recursive: true })));
  await Promise.all([writeFile(join(gitdir, "commondir"), "../..\n"), writeFile(join(worktree, ".git"), `gitdir: ${gitdir}\n`)]);
  const adapter = new ClaudeCodeAdapter();
  const args = async (cwd = repo) => (await adapter.prepareLaunch({
    entryPath, cwd, action: "resume", nativeSessionId: "session", environment: { configDir }, mcpServers: [],
  })).args;
  const defaults = await args();
  assert.deepEqual([flag(defaults, "--setting-sources"), flag(defaults, "--permission-mode"), defaults.includes("--strict-mcp-config")],
    ["user,project,local", "acceptEdits", true]);
  const subProject = join(sub, ".claude", "settings.json");
  const cases: { changes: string[][]; expected?: string; cwds?: string[] }[] = [
    { changes: [[project, "dontAsk"]] },
    ...["auto", "bypassPermissions", "acceptEditz"].map(mode => ({ changes: [[project, mode]], expected: "acceptEdits" })),
    { changes: [[project], [user, "plan", "\uFEFF"]] },
    { changes: [[local, "bypassPermissions"]], expected: "plan" },
    { changes: [[local], [user, "bypassPermissions"]] },
    { changes: [[user, "auto"]] }, { changes: [[user, "bogusMode"]], expected: "acceptEdits" },
    { changes: [[user], [local, "plan"], [subLocal, "auto"]], cwds: [sub, worktreeSub] },
    { changes: [[subLocal, "bypassPermissions"]], cwds: [sub], expected: "plan" },
    { changes: [[subLocal], [local, "manual"]], cwds: [sub] },
    { changes: [[local], [project, "plan"]], cwds: [sub], expected: "acceptEdits" },
    { changes: [[user, "manual"], [subProject, "bogus"]], cwds: [sub], expected: "default" },
  ];
  for (const { changes, expected, cwds = [repo] } of cases) {
    for (const [path, defaultMode, bom = ""] of changes) {
      if (defaultMode === undefined) await rm(path);
      else await writeFile(path, bom + JSON.stringify({ permissions: { defaultMode } }));
    }
    for (const cwd of cwds) assert.equal(flag(await args(cwd), "--permission-mode"), expected, JSON.stringify(changes));
  }
});

test("Claude usage extractors read cache creation tiers and native model context windows", () => {
  const u = extractClaudeUsage({ input_tokens: 1200, cache_read_input_tokens: 8000, cache_creation: { ephemeral_5m_input_tokens: 300, ephemeral_1h_input_tokens: 500 }, output_tokens: 250 });
  assert.deepEqual(u, { inputTokens: 1200, cacheReadTokens: 8000, cacheWriteTokens: 800, outputTokens: 250 });
  const w = extractClaudeModelWindows({ modelUsage: { "claude-sonnet-4-6[1m]": { contextWindow: 1_000_000 }, "claude-haiku-4-5": { contextWindow: 200_000 } } });
  assert.deepEqual([claudeContextWindow(w, "claude-sonnet-4-6"), w.get("claude-haiku-4-5")], [1_000_000, 200_000]);
});

test("Claude model parser normalizes initialize models and listModels queries stream-json initialize", { skip: process.platform === "win32" }, async (t) => {
  assert.deepEqual(
    parseClaudeModels([
      { value: "default", resolvedModel: "claude-opus-5-5", displayName: "Default (recommended)", supportsEffort: true, supportedEffortLevels: ["low", "high"] },
      { value: "opus", resolvedModel: "claude-opus-5-5", displayName: "Opus", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] },
      { value: "opus", resolvedModel: "claude-opus-5-5", displayName: "Opus Duplicate" },
      { value: "claude-fable-5-2[1m]", resolvedModel: "claude-fable-5-2", displayName: "Fable", supportsEffort: true, supportedEffortLevels: ["high", "max", "high"] },
      { value: "sonnet", resolvedModel: "qwen3.7-plus", displayName: "qwen3.7-plus-Sonnet", supportsEffort: false, supportedEffortLevels: ["low"] },
      { value: "haiku", resolvedModel: "claude-haiku-4-5", displayName: "Haiku" },
    ]),
    [
      { id: "opus", label: "Opus (claude-opus-5-5)", reasoningEfforts: ["low", "medium", "high", "xhigh", "max"], quotaBuckets: ["opus"] },
      { id: "claude-fable-5-2[1m]", label: "Fable", reasoningEfforts: ["high", "max"] },
      { id: "sonnet", label: "qwen3.7-plus-Sonnet", reasoningEfforts: [] },
      { id: "haiku", label: "Haiku (claude-haiku-4-5)", reasoningEfforts: [], quotaBuckets: ["haiku"] },
    ],
  );

  const root = await temporary(t);
  const configDir = join(root, "account-config");
  const stamp = join(root, "probe.json");
  await mkdir(configDir, { recursive: true });
  const fakeCli = join(root, "fake-claude.mjs");
  await writeFile(
    fakeCli,
    `#!${process.execPath}
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
if (process.env.FAKE_CLAUDE_MODE === "exit") process.exit(1);
writeFileSync(${JSON.stringify(stamp)}, JSON.stringify({ argv: process.argv.slice(2), configDir: process.env.CLAUDE_CONFIG_DIR }));
process.stdout.write(JSON.stringify({ type: "system", subtype: "ui_invalidate" }) + "\\n");
for await (const line of createInterface({ input: process.stdin })) {
  const req = JSON.parse(line);
  if (req.type !== "control_request" || req.request?.subtype !== "initialize") continue;
  if (process.env.FAKE_CLAUDE_MODE === "error") {
    process.stdout.write(JSON.stringify({ type: "control_response", response: { subtype: "error", request_id: req.request_id, error: "not logged in" } }) + "\\n");
    break;
  }
  process.stdout.write(JSON.stringify({
    type: "control_response",
    response: {
      subtype: "success",
      request_id: req.request_id,
      response: {
        models: [
          { value: "default", resolvedModel: "claude-opus-5-5", displayName: "Default" },
          { value: "opus", resolvedModel: "claude-opus-5-5", displayName: "Opus", supportsEffort: true, supportedEffortLevels: ["low", "high"] },
          { value: "sonnet", resolvedModel: "claude-sonnet-5-5", displayName: "Sonnet", supportsEffort: true, supportedEffortLevels: ["medium", "high"] },
          { value: "haiku", resolvedModel: "claude-haiku-4-5", displayName: "Haiku", supportsEffort: false, supportedEffortLevels: ["low"] },
        ],
      },
    },
  }) + "\\n");
  break;
}
`,
    { mode: 0o755 },
  );

  const adapter = new ClaudeCodeAdapter();
  const listed = await adapter.listModels({ entryPath: fakeCli, environment: { configDir }, timeoutMs: 5_000 });
  assert.deepEqual(listed, {
    grouping: "none",
    source: "protocol",
    models: [
      { id: "opus", label: "Opus (claude-opus-5-5)", reasoningEfforts: ["low", "high"], quotaBuckets: ["opus"] },
      { id: "sonnet", label: "Sonnet (claude-sonnet-5-5)", reasoningEfforts: ["medium", "high"], quotaBuckets: ["sonnet"] },
      { id: "haiku", label: "Haiku (claude-haiku-4-5)", reasoningEfforts: [], quotaBuckets: ["haiku"] },
    ],
  });
  const recorded = JSON.parse(await readText(stamp)) as { argv: string[]; configDir: string };
  assert.equal(recorded.configDir, configDir);
  assert.ok(recorded.argv.includes("--no-session-persistence"));
  assert.equal(flag(recorded.argv, "--setting-sources"), "user");
  assert.equal(flag(recorded.argv, "--input-format"), "stream-json");
  assert.equal(flag(recorded.argv, "--output-format"), "stream-json");

  await assert.rejects(
    adapter.listModels({ entryPath: fakeCli, environment: { configDir, env: { FAKE_CLAUDE_MODE: "error" } }, timeoutMs: 5_000 }),
    { code: "UNAVAILABLE" },
  );
  await assert.rejects(
    adapter.listModels({ entryPath: fakeCli, environment: { configDir, env: { FAKE_CLAUDE_MODE: "exit" } }, timeoutMs: 5_000 }),
    { code: "UNAVAILABLE" },
  );
});

test("W5-33 Claude's large initial image can precede the top-level cwd without leaking a title", async t => {
  const configDir = await realpath(await temporary(t)), cwd = join(configDir, "project");
  const dir = join(configDir, "projects", "fixture");
  await mkdir(dir, { recursive: true });
  const row = { type: "user", message: { cwd, content: [{ type: "text", text: "outside title window" },
    { type: "image", source: { type: "base64", data: "a".repeat(600 * 1024) } }] } };
  for (const [id, data] of [
    ["after", JSON.stringify({ ...row, cwd })],
    ["before", '{"type":"meta"}\r\n' + JSON.stringify({ cwd, ...row })],
    ["outside", JSON.stringify({ ...row, cwd: configDir })],
    ["nested", JSON.stringify(row)],
    ["broken", JSON.stringify({ ...row, cwd }).slice(0, -4)],
    ["over", JSON.stringify({ ...row, padding: "x".repeat(8 * 1024 * 1024), cwd })],
  ]) await writeFile(join(dir, id + ".jsonl"), data);
  const adapter = new ClaudeCodeAdapter(), options = { entryPath: process.execPath, cwd, environment: { configDir } };
  const sessions = await adapter.listNativeSessions(options);
  assert.deepEqual(sessions.map(s => s.nativeSessionId).sort(), ["after", "before"]);
  for (const summary of sessions) {
    assert.equal(summary.cwd, cwd);
    assert.equal(summary.title, undefined);
    assert.equal((await adapter.readHistory({ ...options, nativeSessionId: summary.nativeSessionId })).messages.length, 1);
  }
});

test("W5-33 Claude uses the actual byte boundary for CRLF titles and reads only the missing directory beyond it", async t => {
  const configDir = await realpath(await temporary(t)), cwd = join(configDir, "repo");
  const dir = join(configDir, "projects", "fixture");
  await mkdir(dir, { recursive: true });
  const line = JSON.stringify({ type: "user", cwd, message: { content: "标题" } });
  const prefix = JSON.stringify({ type: "meta", data: "" }) + "\r\n";
  for (const extra of [0, 1]) {
    const bytes = 512 * 1024 + extra - Buffer.byteLength(prefix + line);
    await writeFile(join(dir, "boundary-" + extra + ".jsonl"), prefix.replace('""', '"' + "x".repeat(bytes) + '"') + line);
  }
  const sessions = await new ClaudeCodeAdapter().listNativeSessions({ entryPath: process.execPath, cwd, environment: { configDir } });
  assert.deepEqual(sessions.map(s => [s.nativeSessionId, s.title]).sort(), [["boundary-0", "标题"], ["boundary-1", undefined]]);
});
