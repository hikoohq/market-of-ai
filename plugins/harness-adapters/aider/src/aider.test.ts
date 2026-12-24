import * as assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createAiderAdapter, isSupportedAiderHelp, isSupportedAiderVersion, parseAiderModels, parseAiderVersion } from "./index.js";

async function nativeMember(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "aider-member-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home"), harnessDir = join(root, "member"), cwd = join(root, "workspace");
  await Promise.all([home, harnessDir, cwd].map(path => mkdir(path)));
  const originalHome = process.env.HOME, originalProfile = process.env.USERPROFILE;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  t.after(() => {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    if (originalProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = originalProfile;
  });
  const adapter = createAiderAdapter();
  const installation = { targetId: adapter.targetId, displayName: adapter.displayName, kind: adapter.kind,
    entryPath: process.execPath, available: true, version: "0.85.2" };
  const { environment } = await adapter.resolveLocation({ installation, harnessDir });
  return { root, home, harnessDir, cwd, adapter, environment, sessions: join(harnessDir, ".aider", "hikoo-sessions") };
}

test("native Aider keeps the login HOME and resumes the existing member history in both launch paths", async t => {
  const f = await nativeMember(t);
  assert.equal(f.environment.homeDir, f.home);
  assert.deepEqual(await f.adapter.loginStatus({ environment: f.environment }), { state: "unknown" });
  await writeFile(join(f.home, ".env"), "OPENAI_API_KEY=fixture\n");
  assert.deepEqual(await f.adapter.loginStatus({ environment: f.environment }), { state: "logged-in" });
  const nativeSessionId = "previous";
  const history = join(f.sessions, nativeSessionId + ".md");
  const existing = "Pre-upgrade conversation\n";
  await mkdir(f.sessions, { recursive: true });
  await writeFile(history, existing);
  const options = { entryPath: process.execPath, cwd: f.cwd, action: "resume" as const, nativeSessionId, environment: f.environment };
  const prepared = await f.adapter.prepareTuiLaunch({ options });
  t.after(() => prepared.cleanup?.());
  assert.equal(prepared.env.HOME, f.home);
  assert.equal(prepared.args[prepared.args.indexOf("--chat-history-file") + 1], history);
  assert.ok(prepared.args.includes("--restore-chat-history"));
  const resumed = await f.adapter.openSession(options);
  t.after(() => resumed.close());
  assert.equal(await resumed.fileSize?.(), Buffer.byteLength(existing));
  assert.equal(await readFile(history, "utf8"), existing);
});

test("a first native Aider turn and resume write history inside the controlled member directory", {
  // Windows spawn cannot launch the extensionless shebang fixtures directly.
  skip: process.platform === "win32",
}, async t => {
  const f = await nativeMember(t);
  await assert.rejects(lstat(join(f.home, ".aider")), { code: "ENOENT" });
  const wrapper = join(f.root, "sandbox-fixture"), entryPath = join(f.root, "aider-fixture");
  const seatbelt = "/usr/bin/sandbox-exec";
  const allowed = `(version 1)(allow default)(deny file-write*)(allow file-write* (subpath ${JSON.stringify(f.harnessDir)}) (literal "/dev/null"))`;
  const kernel = process.platform === "darwin" && spawnSync(seatbelt, ["-p", "(version 1)(allow default)", "/usr/bin/true"]).status === 0;
  const command = kernel ? `[${JSON.stringify(seatbelt)}, "-p", ${JSON.stringify(allowed)}, ...process.argv.slice(2)]` : "process.argv.slice(2)";
  await writeFile(wrapper, `#!${process.execPath}
const assert = require("node:assert/strict");
const path = require("node:path");
assert.equal(process.env.HIKOO_SANDBOX_EXEC, undefined);
const [program, ...args] = ${command};
const file = args[args.indexOf("--chat-history-file") + 1];
const relative = path.relative(${JSON.stringify(f.harnessDir)}, file);
assert.ok(relative && !relative.startsWith(".." + path.sep) && relative !== ".." && !path.isAbsolute(relative), file);
const child = require("node:child_process").spawnSync(program, args, { stdio: "inherit" });
process.exitCode = child.status ?? 1;
`, { mode: 0o700 });
  await writeFile(entryPath, `#!${process.execPath}
const args = process.argv.slice(2);
const message = args[args.indexOf("--message") + 1];
require("node:fs").appendFileSync(args[args.indexOf("--chat-history-file") + 1], message + "\\n");
console.log(args.includes("--restore-chat-history") ? "resumed" : "new");
`, { mode: 0o700 });
  t.diagnostic(kernel ? "Seatbelt enforced the member write boundary" : "A launcher fixture enforced the member history path");
  const environment = { ...f.environment, env: { ...f.environment.env, HIKOO_SANDBOX_EXEC: wrapper } };
  const options = { entryPath, cwd: f.cwd, environment };
  const first = await f.adapter.openSession({ ...options, action: "new" });
  t.after(() => first.close());
  const newTurn = await first.send("First turn");
  assert.equal(newTurn.complete, true, newTurn.text);
  assert.equal(newTurn.text, "new");
  const nativeSessionId = first.nativeSessionId;
  assert.ok(nativeSessionId);
  const history = join(f.sessions, nativeSessionId + ".md");
  assert.equal(await readFile(history, "utf8"), "First turn\n");
  await first.close();
  const resumed = await f.adapter.openSession({ ...options, action: "resume", nativeSessionId });
  t.after(() => resumed.close());
  const secondTurn = await resumed.send("Second turn");
  assert.equal(secondTurn.complete, true, secondTurn.text);
  assert.equal(secondTurn.text, "resumed");
  assert.equal(await readFile(history, "utf8"), "First turn\nSecond turn\n");
  await assert.rejects(lstat(join(f.home, ".aider", "hikoo-sessions")), { code: "ENOENT" });
});

test("Aider hands one-shot commands to --message without losing first-turn instructions", {
  // Windows spawn cannot launch the extensionless shebang fixture directly.
  skip: process.platform === "win32",
}, async t => {
  const cwd = await mkdtemp(join(tmpdir(), "aider-command-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const entryPath = join(cwd, "message-fixture");
  await writeFile(entryPath, `#!${process.execPath}
const args = process.argv.slice(2);
console.log(args[args.indexOf("--message") + 1]);
`, { mode: 0o755 });
  const adapter = createAiderAdapter();
  assert.ok(adapter.capabilities.nativeCommands?.some(command => command.name === "ask" && command.dispatch === "prompt"));
  const session = await adapter.openSession({ entryPath, cwd, action: "new", systemPrompt: "Workspace instructions", environment: { homeDir: cwd } });
  try {
    assert.equal((await session.send("/ls")).text, "/ls");
    await assert.rejects(session.send("/ask"), { code: "INVALID_ARGUMENT" });
    assert.equal((await session.send("/ask Explain the parser")).text, "/ask Workspace instructions\n\nExplain the parser");
    assert.equal((await session.send("A normal question")).text, "A normal question");
  } finally { await session.close(); }
});

test("Aider restores history only after a successful model turn and retains the system prompt on startup failure", {
  // Windows spawn cannot launch the extensionless shebang fixture directly.
  skip: process.platform === "win32",
}, async t => {
  const cwd = await mkdtemp(join(tmpdir(), "aider-first-turn-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const entryPath = join(cwd, "message-fixture"), calls = join(cwd, "calls.jsonl");
  await writeFile(entryPath, `#!${process.execPath}
const args = process.argv.slice(2);
const text = args[args.indexOf("--message") + 1];
require("node:fs").appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ text, restore: args.includes("--restore-chat-history") }) + "\\n");
if (text.startsWith("/ask ")) {
  console.error("Fixture failed before opening the history file.");
  process.exitCode = 1;
} else if (text !== "/ls") {
  require("node:fs").appendFileSync(args[args.indexOf("--chat-history-file") + 1], text + "\\n");
}
`, { mode: 0o755 });
  const session = await createAiderAdapter().openSession({ entryPath, cwd, action: "new", systemPrompt: "Workspace instructions", environment: { homeDir: cwd } });
  try {
    assert.equal((await session.send("/ls")).complete, true);
    assert.equal((await session.send("/ask Explain the parser")).complete, false);
    assert.equal(await session.fileSize?.(), null);
    assert.equal((await session.send("First model message")).complete, true);
    assert.equal((await session.send("Continue")).complete, true);
    assert.deepEqual((await readFile(calls, "utf8")).trim().split("\n").map(line => JSON.parse(line)), [
      { text: "/ls", restore: false },
      { text: "/ask Workspace instructions\n\nExplain the parser", restore: false },
      { text: "Workspace instructions\n\nFirst model message", restore: false },
      { text: "Continue", restore: true },
    ]);
  } finally { await session.close(); }
});

test("aider version, help, models parser, --read skill injection, and dual-protocol loopback reject double /v1", {
  // Windows spawn cannot launch the extensionless shebang fixture directly.
  skip: process.platform === "win32",
}, async (t) => {
  assert.equal(parseAiderVersion("aider 0.85.2"), "0.85.2");
  assert.equal(parseAiderVersion("claude 0.85.2"), null);
  assert.equal(isSupportedAiderVersion("0.85.2"), true);
  assert.equal(isSupportedAiderVersion("0.60.0"), false);
  assert.equal(isSupportedAiderHelp("usage: aider [options]\n  --message MSG\n  --yes-always\n"), true);
  assert.deepEqual(parseAiderModels("Models matching:\n- openai/gpt-4o\n- router/vendor/model\n- alias\n- openai/gpt-4o\n"), [
    { id: "openai/gpt-4o", providerId: "openai" },
    { id: "router/vendor/model", providerId: "router" },
    { id: "alias" },
  ]);

  const root = await mkdtemp(join(tmpdir(), "aider-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const seenPaths: string[] = [];
  const server = createServer((req, res) => {
    seenPaths.push(req.url ?? "");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const port = (server.address() as AddressInfo).port;

  const fakeBin = join(root, "fake-aider");
  await writeFile(
    fakeBin,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("aider 0.85.2"); process.exit(0); }
if (args.includes("--help")) { console.log("usage: aider\\n  --message\\n  --yes-always\\n"); process.exit(0); }
if (args.includes("--list-models")) { console.log("- openai/gpt-4o\\n- anthropic/claude-sonnet-4"); process.exit(0); }
(async () => {
  const modelIdx = args.indexOf("--model");
  const model = modelIdx >= 0 ? args[modelIdx + 1] : "";
  const url = model.startsWith("anthropic/")
    ? process.env.ANTHROPIC_API_BASE + "/v1/messages"
    : process.env.OPENAI_API_BASE + "/chat/completions";
  const res = await fetch(url, { method: "POST" });
  const hasRead = args.includes("--read");
  const hasRestore = args.includes("--restore-chat-history");
  process.stdout.write(model + ":" + res.status + ":read=" + hasRead + ":restore=" + hasRestore + "\\n");
})();
`,
    { mode: 0o755 },
  );
  await chmod(fakeBin, 0o755);

  const skillDir = join(root, "skill-a");
  await mkdir(skillDir, { recursive: true });
  await writeFile(join(skillDir, "SKILL.md"), "# Coding Skill\n");

  const adapter = createAiderAdapter();
  const probed = await adapter.probe(fakeBin);
  assert.equal(probed.available, true);
  assert.deepEqual(await adapter.listModels({ entryPath: fakeBin, environment: { homeDir: root, configDir: root } }), {
    grouping: "provider", source: "cli", models: [
      { id: "openai/gpt-4o", providerId: "openai" },
      { id: "anthropic/claude-sonnet-4", providerId: "anthropic" },
    ],
  });

  for (const [protocol, expectedPath] of [
    ["openai-chat", "/v1/chat/completions"],
    ["anthropic-messages", "/v1/messages"],
  ] as const) {
    const loc = await adapter.resolveLocation({ installation: probed, identityProfileDir: join(root, `p-${protocol}`) });
    const session = await adapter.openSession({
      entryPath: fakeBin,
      cwd: root,
      action: "new",
      model: "claude-sonnet-4",
      skills: [{ name: "coding", dirPath: skillDir }],
      environment: loc.environment,
      modelEndpoint: {
        protocol,
        baseUrl: `http://127.0.0.1:${port}/v1/`,
        apiKey: "sk-aider-test",
        defaultModelId: "claude-sonnet-4",
      },
    });
    const historyFile = join(loc.environment!.homeDir!, ".aider", "hikoo-sessions", `${session.nativeSessionId}.md`);
    assert.equal(await session.fileSize?.(), null);
    await writeFile(historyFile, "日志");
    assert.equal(await session.fileSize?.(), Buffer.byteLength("日志"));
    await writeFile(historyFile, "日志 expanded");
    assert.equal(await session.fileSize?.(), Buffer.byteLength("日志 expanded"));
    const turn1 = await session.send("turn one");
    assert.equal(turn1.complete, true);
    assert.ok(turn1.text?.includes(":200:read=true:restore=false"));
    const turn2 = await session.send("turn two");
    assert.equal(turn2.complete, true);
    assert.ok(turn2.text?.includes(":200:read=true:restore=true"));
    assert.equal((await session.history!()).messages.length, 4);
    await session.close();
    assert.equal(await session.fileSize?.(), null);
    assert.equal(seenPaths.at(-1), expectedPath);
    assert.ok(!seenPaths.at(-1)?.includes("/v1/v1"));
  }
});
