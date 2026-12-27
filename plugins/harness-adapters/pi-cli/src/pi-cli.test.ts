import * as assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createPiCliAdapter, isSupportedPiHelp, isSupportedPiVersion, parsePiModels, parsePiVersion } from "./index.js";

test("pi-cli version, help, and models parser work cleanly", () => {
  assert.equal(parsePiVersion("0.73.1\n"), "0.73.1");
  assert.equal(parsePiVersion("claude 1.2.3"), null);
  assert.equal(isSupportedPiVersion("0.73.1"), true);
  assert.equal(isSupportedPiVersion("0.20.0"), false);
  assert.equal(isSupportedPiHelp("Usage: pi [options]\n  --mode <mode>  text, json, or rpc\n"), true);
  assert.deepEqual(
    parsePiModels([
      "Available models:",
      "provider  model  context  max-out",
      "anthropic/claude-sonnet-4",
      "openai  gpt-5",
      "modelscope/code-1",
      "provider-dev  test-v1",
      "Total: 4",
    ].join("\n")),
    [
      { id: "anthropic/claude-sonnet-4", providerId: "anthropic" },
      { id: "openai/gpt-5", providerId: "openai" },
      { id: "modelscope/code-1", providerId: "modelscope" },
      { id: "provider-dev/test-v1", providerId: "provider-dev" },
    ],
  );
});

test("Pi discovers native prompt commands and dispatches compaction through its dedicated RPC", async t => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-command-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const entryPath = join(cwd, "rpc-fixture"), observed = join(cwd, "requests.jsonl");
  await writeFile(entryPath, `#!${process.execPath}
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, type, ...params } = JSON.parse(line);
  const reply = (data, success = true) => console.log(JSON.stringify({ id, type: "response", command: type, success,
    ...(success ? { data } : { error: data }) }));
  if (type === "get_state") return reply({ sessionId: "test-session" });
  if (type === "get_commands") return reply({ commands: [
    { name: "skill:lint", description: "Lint sources", source: "skill" },
    { name: "verify", source: "prompt" }, { name: "VERIFY", source: "template" }, { name: "bad/name" }
  ] });
  require("node:fs").appendFileSync(${JSON.stringify(observed)}, JSON.stringify({ type, ...params }) + "\\n");
  if (type === "compact") return params.customInstructions ? reply({ summary: "Native summary" }) : reply("No earlier messages", false);
  if (type === "prompt") return reply({ disposition: "handled" });
});
`, { mode: 0o755 });
  const adapter = createPiCliAdapter();
  const session = await adapter.openSession({ entryPath, cwd, action: "new", environment: { configDir: cwd, homeDir: cwd } });
  try {
    assert.deepEqual((await session.status()).availableCommands, [
      { name: "skill:lint", description: "Lint sources", dispatch: "prompt", source: "skill" },
      { name: "verify", dispatch: "prompt", source: "project" },
    ]);
    assert.equal((await session.send("/skill:lint src")).complete, true);
    assert.equal((await session.invokeCommand!("compact", "Preserve decisions")).text, "Native summary");
    const rejected = await session.invokeCommand!("compact");
    assert.deepEqual([rejected.accepted, rejected.complete, rejected.error], [false, false, "No earlier messages"]);
    assert.deepEqual((await readFile(observed, "utf8")).trim().split("\n").map(line => JSON.parse(line)), [
      { type: "prompt", message: "/skill:lint src" },
      { type: "compact", customInstructions: "Preserve decisions" },
      { type: "compact" },
    ]);
  } finally { await session.close(); }
});

test("Pi 0.57.1 settles legacy prompts and bounds extensions without terminal events", { timeout: 10_000 }, async t => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-legacy-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const entryPath = join(cwd, "rpc-fixture");
  await writeFile(entryPath, `#!${process.execPath}
const send = frame => console.log(JSON.stringify(frame));
const assistant = text => ({ role: "assistant", content: [{ type: "text", text }] });
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, type, message } = JSON.parse(line);
  const reply = data => send({ id, type: "response", command: type, success: true, data });
  if (type === "get_state") return reply({ sessionId: "legacy-session" });
  if (type === "get_commands") return reply({ commands: [{ name: "verify", source: "prompt" }, { name: "local-status", source: "extension" }] });
  if (type === "compact") return reply({ summary: "Compacted" });
  if (message === "/recover" || message === "/exhaust") {
    reply({ disposition: "started" });
    send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "stale" } });
    send({ type: "message_end", message: { ...assistant("partial"), errorMessage: "429" } });
    send({ type: "agent_end", willRetry: true });
    send({ type: "auto_retry_start", attempt: 1 });
    if (message === "/recover") send({ type: "message_end", message: assistant("Retried") });
    send({ type: "auto_retry_end", attempt: 1, success: message === "/recover", finalError: message === "/exhaust" ? "503" : undefined });
    return send({ type: "agent_settled" });
  }
  if (message === "/retry") {
    reply({ disposition: "started" });
    send({ type: "agent_end", willRetry: true });
    setTimeout(() => {
      send({ type: "message_end", message: assistant("Retried") });
      send({ type: "agent_settled" });
    }, 60);
    return;
  }
  reply();
  if (message === "/reject") return send({ id, type: "response", command: "prompt", success: false, error: "Legacy rejection" });
  if (message === "/verify") {
    const answer = assistant("Legacy reply");
    send({ type: "message_end", message: answer });
    send({ type: "agent_end", messages: [answer] });
  }
});
`, { mode: 0o755 });
  const open = () => createPiCliAdapter().openSession({ entryPath, cwd, action: "new", environment: { configDir: cwd, homeDir: cwd } });
  const legacySession = await open();
  t.after(() => legacySession.close());
  const legacy = await legacySession.send("/verify");
  assert.deepEqual([legacy.complete, legacy.text], [true, "Legacy reply"]);
  assert.equal((await legacySession.status()).state, "exited");
  await legacySession.close();
  const session = await open();
  t.after(() => session.close());
  assert.equal((await session.invokeCommand!("compact")).text, "Compacted");
  assert.equal((await session.send("/retry")).text, "Retried");
  const deltas: { messageId: string; delta: string }[] = [];
  const off = session.onEvent(event => { if (event.type === "text-delta") deltas.push(event); });
  const recovered = await session.send("/recover");
  off();
  assert.deepEqual([recovered.complete, recovered.text, recovered.error], [true, "Retried", undefined]);
  assert.equal(deltas.filter(e => e.messageId === recovered.messageId).map(e => e.delta).join(""), recovered.text);
  assert.equal((await session.send("/exhaust")).error, "503");
  assert.equal((await session.send("/reject")).error, "Legacy rejection");

  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const unfinished = session.send("/local-status");
    // The next request's response is a barrier after the prompt acknowledgement on the same pipe.
    await session.fileSize?.();
    t.mock.timers.runAll();
    const outcome = await unfinished;
    assert.deepEqual([outcome.accepted, outcome.complete], [true, false]);
    assert.match(outcome.error ?? "", /terminal event/);
    assert.equal((await session.status()).state, "exited");
  } finally { t.mock.timers.reset(); }
});

test("closing Pi RPC reaps an owned descendant after the parent exits", { skip: process.platform === "win32", timeout: 8_000 }, async t => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-owned-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const entryPath = join(cwd, "rpc-fixture"), pidFile = join(cwd, "child.pid");
  await writeFile(entryPath, `#!${process.execPath}
const { spawn } = require("node:child_process");
const { createInterface } = require("node:readline");
const { writeFileSync } = require("node:fs");
const child = spawn(process.execPath, ["-e", 'process.on("SIGTERM", () => {}); process.send("ready"); setInterval(() => {}, 200);'],
  { stdio: ["ignore", "ignore", "ignore", "ipc"] });
const ready = new Promise(resolve => child.once("message", () => {
  writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
  child.disconnect();
  child.unref();
  resolve();
}));
createInterface({ input: process.stdin }).on("line", async line => {
  const { id, type } = JSON.parse(line);
  await ready;
  console.log(JSON.stringify({ id, type: "response", command: type, success: true, data: { sessionId: "native" } }));
});
`, { mode: 0o755 });
  const session = await createPiCliAdapter().openSession({ entryPath, cwd, action: "new", environment: { configDir: cwd, homeDir: cwd } });
  t.after(() => session.close());
  const pid = Number(await readFile(pidFile, "utf8"));
  assert.ok(pid > 0);
  assert.doesNotThrow(() => process.kill(pid, 0));
  await session.close();
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});

test("pi-cli RPC session supports steer, LF framing with U+2028, 3-protocol models.json loopback without /v1/v1, and local usage scan", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-rpc-test-"));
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

  const fakeBin = join(root, "fake-pi");
  await writeFile(
    fakeBin,
    `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("0.73.1"); process.exit(0); }
if (args.includes("--help")) { console.log("Usage: pi [options]\\n  --mode <mode>  Output mode: text, json, or rpc\\n"); process.exit(0); }
if (args.includes("--list-models")) { console.log("anthropic/claude-sonnet-4\\nopenai/gpt-5"); process.exit(0); }
let buf = "";
let steered = "";
process.stdin.on("data", async (chunk) => {
  buf += chunk.toString("utf8");
  let idx = buf.indexOf("\\n");
  while (idx >= 0) {
    const line = buf.slice(0, idx);
    buf = buf.slice(idx + 1);
    if (line.trim()) {
      const cmd = JSON.parse(line);
      if (cmd.type === "get_state") {
        process.stdout.write(JSON.stringify({ id: cmd.id, type: "response", command: "get_state", success: true, data: { sessionId: "pi-sess-1", sessionFile: path.join(args[args.indexOf("--session-dir") + 1], "pi-sess-1.jsonl") } }) + "\\n");
      } else if (cmd.type === "get_commands") {
        process.stdout.write(JSON.stringify({ id: cmd.id, type: "response", command: "get_commands", success: true, data: { commands: [] } }) + "\\n");
      } else if (cmd.type === "steer") {
        steered = cmd.message;
        process.stdout.write(JSON.stringify({ id: cmd.id, type: "response", command: "steer", success: true, data: { disposition: "queued" } }) + "\\n");
      } else if (cmd.type === "prompt") {
        process.stdout.write(JSON.stringify({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } }) + "\\n");
        const modelsPath = path.join(process.env.PI_CODING_AGENT_DIR, "models.json");
        let reply = "pi\\u2028ok";
        if (fs.existsSync(modelsPath)) {
          const raw = fs.readFileSync(modelsPath, "utf8");
          if (raw.includes("sk-pi-secret")) throw new Error("plaintext key leaked to models.json");
          const cfg = JSON.parse(raw);
          const p = cfg.providers.hikoo;
          const suffix = p.api === "anthropic-messages" ? "/v1/messages" : p.api === "openai-responses" ? "/responses" : "/chat/completions";
          const res = await fetch(p.baseUrl + suffix, { method: "POST" });
          reply = p.api + ":" + res.status;
        }
        setTimeout(() => {
          const text = steered ? reply + "|steered:" + steered : reply;
          process.stdout.write(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: text } }) + "\\n");
          process.stdout.write(JSON.stringify({ type: "agent_settled", aborted: false }) + "\\n");
        }, 60);
      }
    }
    idx = buf.indexOf("\\n");
  }
});
`,
    { mode: 0o755 },
  );
  await chmod(fakeBin, 0o755);

  const adapter = createPiCliAdapter();
  assert.equal(adapter.capabilities.releaseTier, "ga");
  assert.equal(adapter.capabilities.steer, true);

  const probed = await adapter.probe(fakeBin);
  assert.equal(probed.available, true);
  assert.deepEqual(await adapter.listModels({ entryPath: fakeBin, environment: { homeDir: root, configDir: root } }), {
    grouping: "provider", source: "cli", models: [
      { id: "anthropic/claude-sonnet-4", providerId: "anthropic" },
      { id: "openai/gpt-5", providerId: "openai" },
    ],
  });

  // Test U+2028 safe framing + live steer without gateway
  const baseLoc = await adapter.resolveLocation({ installation: probed, identityProfileDir: join(root, "plain") });
  const plainSession = await adapter.openSession({ entryPath: fakeBin, cwd: root, action: "new", environment: baseLoc.environment });
  assert.equal(plainSession.nativeSessionId, "pi-sess-1");
  const sessionFile = join(baseLoc.environment!.configDir!, "sessions", "pi-sess-1.jsonl");
  assert.equal(await plainSession.fileSize?.(), null);
  await writeFile(sessionFile, "日志");
  assert.equal(await plainSession.fileSize?.(), Buffer.byteLength("日志"));
  await writeFile(sessionFile, "日志 plus");
  assert.equal(await plainSession.fileSize?.(), Buffer.byteLength("日志 plus"));
  const pendingTurn = plainSession.send("start work");
  await new Promise((r) => setTimeout(r, 15));
  const steerRes = await plainSession.steer!("focus on tests");
  assert.deepEqual(steerRes, { accepted: true, mode: "native" });
  const plainTurn = await pendingTurn;
  assert.equal(plainTurn.complete, true);
  assert.equal(plainTurn.text, "pi\u2028ok|steered:focus on tests");
  await plainSession.close();
  assert.equal(await plainSession.fileSize?.(), null);

  // Test 3-protocol loopback gateway rejecting double /v1 and zero plaintext key on disk
  for (const [protocol, expectedPath] of [
    ["openai-chat", "/v1/chat/completions"],
    ["openai-responses", "/v1/responses"],
    ["anthropic-messages", "/v1/messages"],
  ] as const) {
    const loc = await adapter.resolveLocation({
      installation: probed,
      identityProfileDir: join(root, `gw-${protocol}`),
      isolatedConfig: true,
    });
    const session = await adapter.openSession({
      entryPath: fakeBin,
      cwd: root,
      action: "new",
      model: "claude-sonnet-4",
      environment: loc.environment,
      modelEndpoint: {
        protocol,
        baseUrl: `http://127.0.0.1:${port}/v1/`,
        apiKey: "sk-pi-secret",
        defaultModelId: "claude-sonnet-4",
      },
    });
    const turn = await session.send("ping");
    assert.equal(turn.complete, true);
    assert.ok(turn.text?.includes(":200"));
    await session.close();
    assert.equal(seenPaths.at(-1), expectedPath);
    assert.ok(!seenPaths.at(-1)?.includes("/v1/v1"));
  }

  // Test local usage scan from sessions/*.jsonl
  const usageRoot = join(root, "usage-agent");
  const sessionsDir = join(usageRoot, "sessions");
  await mkdir(sessionsDir, { recursive: true });
  await writeFile(
    join(sessionsDir, "sess-1.jsonl"),
    JSON.stringify({
      id: "e1",
      timestamp: "2026-12-08T01:00:00Z",
      message: {
        role: "assistant",
        model: "claude-sonnet-4",
        usage: { input: 500, output: 120, cacheRead: 200, cacheWrite: 50 },
      },
    }) + "\n",
  );
  const prevDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = usageRoot;
  t.after(() => {
    if (prevDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevDir;
  });
  const usage = await adapter.readUsage();
  assert.equal(usage.scannedFiles.length, 1);
  assert.equal(usage.scannedFiles[0]?.records[0]?.inputTokens, 500);
  assert.equal(usage.scannedFiles[0]?.records[0]?.outputTokens, 120);
  assert.equal(usage.scannedFiles[0]?.records[0]?.cacheReadTokens, 200);
});

test("W10-33 Pi rejects MCP before spawning RPC", async t => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-mcp-")), entryPath = join(cwd, "pi"), marker = join(cwd, "spawned");
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(entryPath, `#!${process.execPath}\nrequire("node:fs").writeFileSync(${JSON.stringify(marker)}, "yes");`, { mode: 0o755 });
  await assert.rejects(createPiCliAdapter().openSession({ entryPath, cwd, action: "new", environment: { configDir: cwd, homeDir: cwd },
    mcpServers: [{ name: "hikoo-group-chat", transport: "stdio", command: "fixture" }] }),
    { code: "NOT_SUPPORTED", details: { code: "ADAPTER_MCP_UNSUPPORTED" } });
  await assert.rejects(readFile(marker), { code: "ENOENT" });
});
