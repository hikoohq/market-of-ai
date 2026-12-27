import * as assert from "node:assert/strict";
import { appendFile, chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  createGeminiCliAdapter,
  isConfiguredGeminiMcpPermission,
  isSupportedGeminiCliHelp,
  isSupportedGeminiCliVersion,
  parseGeminiCliVersion,
} from "./index.js";
import { findGeminiSessionFile, readUsage } from "./usage.js";

test("Gemini launches old and new executables with the flags they advertise and leaves ACP off the TUI", async t => {
  const root = await mkdtemp(join(tmpdir(), "gemini-acp-flags-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const entryPath = join(root, "gemini"), adapter = createGeminiCliAdapter();
  const calls = join(root, "calls.log");
  const options = { entryPath, cwd: root, action: "new" as const, environment: { homeDir: root }, model: "fixture-model" };
  const binary = (version: string, flag: string) => writeFile(entryPath, `#!${process.execPath}\n` +
    `require("node:fs").appendFileSync(${JSON.stringify(calls)}, process.argv[2] + "\\n");\n` +
    `console.log(process.argv[2] === '--version' ? '${version}' : 'Usage: gemini [options] ${flag}');\n`, { mode: 0o700 });
  await binary("0.21.0", "--experimental-acp");
  assert.equal((await adapter.prepareLaunch(options)).args[0], "--acp");
  await assert.rejects(readFile(calls, "utf8"), { code: "ENOENT" });
  assert.equal((await adapter.probe(entryPath)).available, true);
  assert.equal((await adapter.prepareLaunch(options)).args[0], "--experimental-acp");
  assert.deepEqual((await adapter.prepareTuiLaunch({ options })).args, ["--model", "fixture-model"]);
  await binary("0.72.1", "--acp");
  assert.equal((await adapter.prepareLaunch(options)).args[0], "--acp");
  assert.equal(await readFile(calls, "utf8"), "--version\n--help\n");
  assert.equal((await adapter.probe(entryPath)).available, true);
  assert.equal((await adapter.prepareLaunch(options)).args[0], "--acp");
  assert.equal(await readFile(calls, "utf8"), "--version\n--help\n--version\n--help\n");
});

test("cold Gemini history and session listing use the installed binary's ACP flag", async t => {
  for (const [version, flag] of [["0.21.0", "--experimental-acp"], ["0.72.1", "--acp"]]) {
    const root = await realpath(await mkdtemp(join(tmpdir(), "gemini-history-")));
    t.after(() => rm(root, { recursive: true, force: true }));
    const entryPath = join(root, "gemini.mjs"), log = join(root, "calls.jsonl");
    const coreUrl = import.meta.resolve("@hikoo-core/ai-tide-core");
    const acpHelperUrl = new URL("../../test/acp.mjs", import.meta.url).href;
    const sessionId = "history-session";
    await writeFile(entryPath, `#!${process.execPath}
import { appendFileSync } from "node:fs";
import { serveAcp } from ${JSON.stringify(acpHelperUrl)};
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
const flag = ${JSON.stringify(flag)};
if (!args.includes("--help") && !args.includes(flag)) {
  console.error("Unexpected ACP flag");
  process.exit(2);
}
const { on, replay } = await serveAcp(${JSON.stringify(coreUrl)}, {
  version: ${JSON.stringify(version)}, help: "Usage: gemini [options] " + flag, capabilities: { list: {} },
});
on("list", () => ({ sessions: [{ sessionId: ${JSON.stringify(sessionId)}, cwd: ${JSON.stringify(root)} }] }));
on("load", ({ sessionId }) => { replay(sessionId, "Restored reply"); return {}; });
`, { mode: 0o700 });
    const options = { entryPath, cwd: root, environment: { homeDir: root } };
    const listing = createGeminiCliAdapter();
    assert.deepEqual((await listing.listNativeSessions(options)).map(row => row.nativeSessionId), [sessionId]);
    assert.deepEqual((await listing.listNativeSessions(options)).map(row => row.nativeSessionId), [sessionId]);
    const history = await createGeminiCliAdapter().readHistory({ ...options, nativeSessionId: sessionId });
    assert.deepEqual(history.messages.map(row => row.role), ["user", "assistant"]);
    assert.deepEqual(history.messages.at(-1)?.parts, [{ type: "text", text: "Restored reply" }]);
    assert.deepEqual((await readFile(log, "utf8")).trim().split("\n").map(line => JSON.parse(line)),
      [["--help"], [flag], [flag], ["--help"], [flag]]);
  }
});

test("gemini-cli version/help parser excludes agy/antigravity and accepts @google/gemini-cli", () => {
  assert.equal(parseGeminiCliVersion("0.72.1\n"), "0.72.1");
  assert.equal(parseGeminiCliVersion("gemini 0.34.0-preview.1"), "0.34.0-preview.1");
  assert.equal(parseGeminiCliVersion("agy 1.5.0"), null);
  assert.equal(parseGeminiCliVersion("Antigravity CLI 1.5.0"), null);
  assert.equal(isSupportedGeminiCliVersion("0.72.1"), true);
  assert.equal(isSupportedGeminiCliVersion("0.9.0"), false);
  assert.equal(isSupportedGeminiCliHelp("Usage: gemini [options]\n  --acp  Start in ACP mode\n"), true);
  assert.equal(isSupportedGeminiCliHelp("Usage: gemini [options]\n  --experimental-acp\n"), true);
  assert.equal(isSupportedGeminiCliHelp("Usage: agy acp\n"), false);
});

test("gemini-cli MCP permission helper matches _meta['gemini-cli'].mcp.server_name strictly", () => {
  const configured = new Set(["hikoo-group-chat"]);
  assert.equal(
    isConfiguredGeminiMcpPermission(
      { toolCall: { _meta: { "gemini-cli": { mcp: { server_name: "hikoo-group-chat", tool_name: "send_message" } } } } },
      configured,
    ),
    true,
  );
  assert.equal(
    isConfiguredGeminiMcpPermission(
      { toolCall: { _meta: { "gemini-cli": { mcp: { server_name: "untrusted-server", tool_name: "exec" } } } } },
      configured,
    ),
    false,
  );
});

test("gemini-cli probe, isolated ACP session, skills mount, and local usage scan work via mock CLI", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "gemini-cli-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const coreUrl = import.meta.resolve("@hikoo-core/ai-tide-core");
  const acpHelperUrl = new URL("../../test/acp.mjs", import.meta.url).href;
  const argvFile = join(root, "argv.json");
  const fakeBin = join(root, "fake-gemini.mjs");
  await writeFile(
    fakeBin,
    `#!${process.execPath}
import { writeFileSync } from "node:fs";
import { serveAcp } from ${JSON.stringify(acpHelperUrl)};
const args = process.argv.slice(2);
writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify({ args, geminiHome: process.env.GEMINI_CLI_HOME }));
const { on, prompt, update } = await serveAcp(${JSON.stringify(coreUrl)}, {
  version: "0.72.1",
  help: "Usage: gemini [options]\\n  --acp  Start in ACP mode\\n  --model <model>\\n",
});
on("new", () => {
  update("gem-sess-1", {
    sessionUpdate: "available_commands_update",
    availableCommands: [
      { name: "init", description: "Generate GEMINI.md" },
      { name: "custom:lint", description: "Run custom lint", input: { hint: "[path]" } },
    ],
  });
  return { sessionId: "gem-sess-1" };
});
prompt(() => "gemini mock reply");
`,
    { mode: 0o755 },
  );
  await chmod(fakeBin, 0o755);

  const adapter = createGeminiCliAdapter();
  assert.ok(adapter.capabilities.nativeCommands?.some((c) => c.name === "init" && c.dispatch === "prompt"));
  const probed = await adapter.probe(fakeBin);
  assert.equal(probed.available, true);
  assert.equal(probed.version, "0.72.1");

  const isolatedHome = join(root, "profile-a");
  const skillDir = join(root, "skill-review");
  await mkdir(skillDir, { recursive: true });
  await writeFile(join(skillDir, "SKILL.md"), "# Review\n");

  const loc = await adapter.resolveLocation({ installation: probed, identityProfileDir: isolatedHome });
  const session = await adapter.openSession({
    entryPath: fakeBin,
    cwd: root,
    action: "new",
    model: "gemini-2.5-pro",
    extraDirs: [root],
    skills: [{ name: "code-review", dirPath: skillDir }],
    environment: loc.environment,
  });
  t.after(() => session.close());
  assert.deepEqual((await session.status()).availableCommands, [
    { name: "init", description: "Generate GEMINI.md", dispatch: "prompt" },
    { name: "custom:lint", description: "Run custom lint", argHint: "[path]", dispatch: "prompt" },
  ]);
  const sessionDir = join(isolatedHome, ".gemini", "tmp", "project", "chats");
  await mkdir(sessionDir, { recursive: true });
  const sessionFile = join(sessionDir, "session-test.json");
  const jsonlFile = sessionFile + "l";
  assert.equal(await session.fileSize?.(), null);
  const first = JSON.stringify({ sessionId: "gem-sess-1", messages: ["日志"] });
  await writeFile(sessionFile, first);
  assert.equal(await session.fileSize?.(), Buffer.byteLength(first));
  const second = JSON.stringify({ sessionId: "gem-sess-1", messages: ["日志", "growth"] });
  await writeFile(sessionFile, second);
  assert.equal(await session.fileSize?.(), Buffer.byteLength(second));
  const jsonl = JSON.stringify({ sessionId: "gem-sess-1", projectHash: "fixture" }) + "\n" +
    JSON.stringify({ type: "user", content: "日志" }) + "\n";
  await writeFile(jsonlFile, jsonl);
  assert.equal(await session.fileSize?.(), Buffer.byteLength(jsonl));
  const growth = JSON.stringify({ type: "gemini", content: "growth" }) + "\n";
  await appendFile(jsonlFile, growth);
  assert.equal(await session.fileSize?.(), Buffer.byteLength(jsonl + growth));
  const other = join(sessionDir, "session-other.jsonl");
  await writeFile(other, JSON.stringify({ sessionId: "gem-sess-10" }) + "\n");
  const jsonlSize = await session.fileSize?.();
  assert.equal(jsonlSize, Buffer.byteLength(jsonl + growth));
  await writeFile(other, JSON.stringify({ sessionId: "gem-sess-1" }) + "\n");
  assert.equal(await session.fileSize?.(), null);
  await rm(other);
  await rm(sessionFile);
  assert.equal(await session.fileSize?.(), jsonlSize);
  await writeFile(other, JSON.stringify({ sessionId: "gem-sess-1" }) + "\n");
  assert.equal(await session.fileSize?.(), null);
  await rm(other);
  const turn = await session.send("hello gemini");
  assert.equal(turn.complete, true);
  assert.equal(turn.text, "gemini mock reply");
  const pendingSize = session.fileSize?.();
  await session.close();
  assert.equal(await pendingSize, null);
  assert.equal(await session.fileSize?.(), null);
  await rm(jsonlFile);

  const recorded = JSON.parse(await readFile(argvFile, "utf8"));
  assert.equal(recorded.geminiHome, isolatedHome);
  assert.ok(recorded.args.includes("--acp"));
  assert.ok(recorded.args.includes("--model"));
  assert.ok(recorded.args.includes("gemini-2.5-pro"));
  assert.ok(recorded.args.includes("--include-directories"));

  // Local usage scan from .gemini/tmp/<proj>/chats/session-*.json
  const prevHome = process.env.GEMINI_CLI_HOME;
  process.env.GEMINI_CLI_HOME = isolatedHome;
  t.after(() => {
    if (prevHome === undefined) delete process.env.GEMINI_CLI_HOME;
    else process.env.GEMINI_CLI_HOME = prevHome;
  });
  const chatsDir = join(isolatedHome, ".gemini", "tmp", "proj-1", "chats");
  await mkdir(chatsDir, { recursive: true });
  await writeFile(
    join(chatsDir, "session-2026.json"),
    JSON.stringify({
      sessionId: "gem-u1",
      messages: [
        { id: "m1", type: "user", timestamp: "2026-12-08T00:00:00Z" },
        {
          id: "m2",
          type: "gemini",
          model: "gemini-2.5-pro",
          timestamp: "2026-12-08T00:00:05Z",
          tokens: { input: 1200, output: 300, cached: 400, thoughts: 50 },
        },
      ],
    }),
  );
  const usage = await adapter.readUsage();
  assert.equal(usage.scannedFiles.length, 1);
  assert.equal(usage.scannedFiles[0]?.records[0]?.inputTokens, 1200);
  assert.equal(usage.scannedFiles[0]?.records[0]?.outputTokens, 300);
  assert.equal(usage.scannedFiles[0]?.records[0]?.cacheReadTokens, 400);
  assert.equal(usage.scannedFiles[0]?.records[0]?.reasoningTokens, 50);
});

test("Gemini locates bounded JSON and JSONL metadata without following symlinks or guessing collisions", async t => {
  const root = await mkdtemp(join(tmpdir(), "gemini-size-locator-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const geminiDir = join(root, ".gemini"), chats = join(geminiDir, "tmp", "project", "chats");
  await mkdir(chats, { recursive: true });
  const id = 'session-"full-id', legacy = join(chats, "session-legacy.json");
  await writeFile(legacy, JSON.stringify({ sessionId: id, messages: ["x".repeat(70 * 1024)] }));
  assert.equal(await findGeminiSessionFile(geminiDir, id), await realpath(legacy));
  assert.equal(await findGeminiSessionFile(geminiDir, 'session-"full'), undefined);

  const jsonl = legacy + "l";
  await writeFile(jsonl, JSON.stringify({ sessionId: id, projectHash: "fixture" }) + "\n" + JSON.stringify({ type: "gemini", content: "ok" }) + "\n");
  assert.equal(await findGeminiSessionFile(geminiDir, id), await realpath(jsonl));
  const anotherDir = join(geminiDir, "tmp", "other", "chats");
  await mkdir(anotherDir, { recursive: true });
  const other = join(anotherDir, "session-legacy.jsonl");
  await writeFile(other, JSON.stringify({ sessionId: id }) + "\n");
  assert.equal(await findGeminiSessionFile(geminiDir, id), undefined);
  await rm(other);
  await rm(jsonl);
  const differentStem = join(chats, "session-other.jsonl");
  await writeFile(differentStem, JSON.stringify({ sessionId: id }) + "\n");
  assert.equal(await findGeminiSessionFile(geminiDir, id), undefined);
  await rm(differentStem);

  const outside = join(root, "outside");
  await mkdir(outside);
  await writeFile(join(outside, "session-external.jsonl"), JSON.stringify({ sessionId: "outside-id" }) + "\n");
  await symlink(outside, join(geminiDir, "tmp", "linked-dir"));
  await symlink(join(outside, "session-external.jsonl"), join(chats, "session-linked.jsonl"));
  assert.equal(await findGeminiSessionFile(geminiDir, "outside-id"), undefined);
  const otherGemini = join(root, "other-gemini");
  await mkdir(otherGemini);
  await symlink(join(geminiDir, "tmp"), join(otherGemini, "tmp"));
  assert.equal(await findGeminiSessionFile(otherGemini, id), undefined);
});

test("Gemini usage keeps a single ID across migrated JSONL messages without IDs", async t => {
  const root = await mkdtemp(join(tmpdir(), "gemini-usage-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "tmp", "session-1.json"), header = { sessionId: "s" };
  const user = { type: "user", content: "hi" };
  const reply = { type: "gemini", timestamp: "2026-12-08T00:00:05Z", tokens: { input: 2, output: 3 } };
  await mkdir(join(root, "tmp"));
  await writeFile(path, JSON.stringify({ ...header, messages: [user, reply] }));
  await writeFile(path + "l", [header, user, { lastUpdated: reply.timestamp }, reply,
    { ...reply, id: "new", tokens: { input: 7, output: 1 } }].map(row => JSON.stringify(row)).join("\n") + "\n{");
  const result = await readUsage("gemini-cli", root);
  const rows = result.scannedFiles.flatMap(file => file.records);
  assert.equal(rows.length, 3);
  assert.deepEqual([...new Map(rows.map(row => [row.id, row.inputTokens])).values()].sort(), [2, 7]);
});
