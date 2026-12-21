import * as assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { test, type TestContext } from "node:test";
import { JsonRpcPeer, LineTransport } from "@hikoo-core/ai-tide-core";
import type { HarnessTurnEvent } from "@hikoo-core/ai-law-contracts";
import { AntigravityBridgeHost } from "./bridge-host.js";
import { AntigravityDesktopAdapter } from "./index.js";
import type { StdioMcpProxy } from "./mcp-proxy.js";

async function tempDir(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "ag '-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function hookCommand(configDir: string): Promise<string> {
  const config = JSON.parse(await readFile(join(configDir, "hooks.json"), "utf8"));
  const [preTool] = config["hikoo-approval-guard"].PreToolUse;
  assert.equal(preTool.matcher, "*");
  const [{ command, type, timeout }] = preTool.hooks;
  assert.deepEqual([type, timeout], ["command", 5]);
  return command;
}

async function runHook(command: string, input: string) {
  const child = spawn("/bin/sh", ["-c", command], { stdio: ["pipe", "pipe", "pipe"] });
  const result = Promise.all([once(child, "close"), text(child.stdout), text(child.stderr)]);
  child.stdin.end(input);
  const [exit, stdout, stderr] = await result;
  assert.deepEqual(exit, [0, null]);
  assert.equal(stderr, "");
  return stdout;
}

const payload = (conversationId: string, name: string, args?: Record<string, unknown>) =>
  JSON.stringify({ hookEventName: "PreToolUse", conversationId, toolCall: { name, args } });

async function askHookSocket(path: string, input: string) {
  const socket = connect(path);
  const reply = text(socket);
  socket.write(input + "\n");
  return JSON.parse(await reply);
}

test("Antigravity hook preserves user hooks and only decides for managed conversations", { skip: process.platform === "win32" }, async t => {
  const root = await tempDir(t), file = join(root, "hooks.json");
  const existing = { "user-hook": { PostToolUse: [{ matcher: "write_file", hooks: [{ command: "true" }] }] } };
  await writeFile(file, JSON.stringify(existing));
  await chmod(file, 0o640);
  const host = new AntigravityBridgeHost(root);
  t.after(() => host.close());
  await host.ensureDesktopSetup(root);
  const command = await hookCommand(root);
  const saved = await readFile(file, "utf8"), before = await stat(file);
  await host.ensureDesktopSetup(root);
  const after = await stat(file);
  assert.equal(await readFile(file, "utf8"), saved);
  assert.equal(after.ino, before.ino);
  assert.equal(after.mode & 0o777, 0o640);
  assert.deepEqual(JSON.parse(saved)["user-hook"], existing["user-hook"]);
  assert.equal(await runHook(command, payload("managed", "run_command")), "{}\n");
  assert.equal(await runHook(command, "not JSON"), "{}\n");

  await host.start();
  assert.equal((await stat(host.hookSocketPath)).mode & 0o777, 0o600);
  assert.equal(await runHook(command, payload("user-session", "ask_question")), "{}\n");
  assert.equal(await runHook(command, payload("", "run_command")), "{}\n");
  for (const [mode, name, decision] of [
    ["read-only", "read_file", "allow"], ["read-only", "edit_file", "deny"], ["read-only", "run_command", "deny"],
    ["edits", "edit_file", "allow"], ["edits", "run_command", "deny"],
    ["full-access", "run_command", "allow"], ["full-access", "AskUserQuestion", "deny"],
    ["inherit", "ask_question", "deny"], ["inherit", "run_command", undefined],
  ] as const) {
    host.registerManagedSession("managed", mode, "owner");
    const reply = JSON.parse(await runHook(command, payload("managed", name)));
    assert.equal(reply.decision, decision, `${mode} ${name}`);
    if (decision === "deny") assert.match(reply.reason, /Hikoo/);
  }
  host.registerManagedSession("managed", "read-only", "owner");
  host.unregisterManagedSession("managed", "owner");
  assert.equal(await runHook(command, payload("managed", "run_command")), "{}\n");
  await host.close();
  await assert.rejects(stat(host.hookSocketPath), { code: "ENOENT" });
});

test("Antigravity validates both hook endpoints and checks the current owner's mounted MCP", { skip: process.platform === "win32" }, async t => {
  const root = await tempDir(t);
  const host = new AntigravityBridgeHost(root);
  t.after(() => host.close());
  await host.ensureDesktopSetup(root);
  await host.start();
  const command = await hookCommand(root);
  const ask = (input: string) => askHookSocket(host.hookSocketPath, input);
  const args = { ServerName: "hikoo-group-chat", ToolName: "send_message" };
  host.registerManagedSession("managed", "read-only", "old");
  const lazy = payload("managed", "call_mcp_tool", args);
  const eager = payload("managed", "mcp__hikoo-group-chat__send_message");
  assert.equal((await ask(lazy)).decision, "deny");
  assert.equal((await ask(eager)).decision, "deny");

  const oldProxy = { serverName: "hikoo-group-chat", async close() {} } as StdioMcpProxy;
  const proxy = { ...oldProxy } as StdioMcpProxy;
  host.registerManagedSession("managed", "full-access", "old", oldProxy);
  host.registerMcp("managed", oldProxy);
  host.registerManagedSession("managed", "read-only", "new", proxy);
  assert.equal((await ask(lazy)).decision, "deny");
  host.registerMcp("managed", proxy);
  host.unregisterManagedSession("managed", "old");
  host.unregisterMcp("managed", oldProxy);
  assert.deepEqual(JSON.parse(await runHook(command, lazy)), { decision: "allow" });
  assert.deepEqual(await ask(eager), { decision: "allow" });
  assert.equal((await ask(payload("managed", "mcp__hikoo-relay__send_message"))).decision, "deny");
  assert.equal((await ask(payload("managed", "mcp__hikoo-group-chat-other__send_message"))).decision, "deny");
  assert.equal((await ask(payload("managed", "run_command"))).decision, "deny");

  for (const malformed of [
    { conversationId: "managed", toolCall: { name: "run_command" } },
    { hookEventName: "PostToolUse", conversationId: "managed", toolCall: { name: "run_command" } },
    { hookEventName: "PreToolUse", conversationId: " ", toolCall: { name: "run_command" } },
    { hookEventName: "PreToolUse", conversationId: "managed", toolCall: { name: " " } },
  ]) {
    const input = JSON.stringify(malformed);
    assert.equal(await runHook(command, input), "{}\n");
    assert.deepEqual(await ask(input), {});
  }
  const incomplete = payload("managed", "call_mcp_tool", { ServerName: "hikoo-group-chat" });
  assert.equal(JSON.parse(await runHook(command, incomplete)).decision, "deny");
  assert.equal((await ask(incomplete)).decision, "deny");
  host.unregisterMcp("managed", proxy);
  assert.equal((await ask(lazy)).decision, "deny");
  host.unregisterManagedSession("managed", "new");
  assert.deepEqual(await ask(lazy), {});
});

test("Antigravity leaves a user-owned hook and a concurrent hooks.json change intact", { skip: process.platform === "win32" }, async t => {
  const root = await tempDir(t), file = join(root, "hooks.json");
  const host = new AntigravityBridgeHost(root);
  t.after(() => host.close());
  const id = "hikoo-approval-guard";
  const userHook = { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: "echo user-owned" }] }] };
  const existing = JSON.stringify({ [id]: userHook, unrelated: userHook });
  await writeFile(file, existing, { mode: 0o640 });
  await host.ensureDesktopSetup(root);
  assert.equal(await readFile(file, "utf8"), existing);

  const upgrade = JSON.stringify({ [id]: {
    enabled: false, PostToolUse: [],
    PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: "'node' '/old Hikoo/hook-bridge.js' '/tmp/hikoo-ag-0123456789ab/h.sock'" }] }],
  }, unrelated: userHook });
  await writeFile(file, upgrade);
  await host.ensureDesktopSetup(root);
  const upgraded = JSON.parse(await readFile(file, "utf8"));
  assert.deepEqual(Object.keys(upgraded[id]), ["PreToolUse"]);
  assert.deepEqual(upgraded.unrelated, userHook);
  await hookCommand(root);

  await writeFile(file, upgrade);
  const concurrent = JSON.stringify({ [id]: userHook, concurrent: userHook });
  const original = host["writeJsonIfChanged"].bind(host);
  const writeSpy = t.mock.method(host as unknown as { writeJsonIfChanged: typeof original }, "writeJsonIfChanged", async (
    ...args: Parameters<typeof original>
  ) => {
    if (args[0] === file) await writeFile(file, concurrent);
    return original(...args);
  });
  await host.ensureDesktopSetup(root);
  assert.ok(writeSpy.mock.callCount() > 0);
  assert.equal(await readFile(file, "utf8"), concurrent);
  assert.equal((await stat(file)).mode & 0o777, 0o640);
});

test("Antigravity keeps managed policy from first input through native completion after close", { skip: process.platform === "win32", timeout: 10_000 }, async t => {
  const root = await tempDir(t);
  const adapter = new AntigravityDesktopAdapter({ configDir: root, runtimeDir: root, homeDir: root, pollIntervalMs: 60_000 });
  t.after(() => adapter.dispose());
  await adapter.prepare();
  const host = adapter["bridge"];
  const releases = t.mock.method(host, "releaseManagedSessionWhenIdle");
  const socket = connect(host.bridgeSocketPath);
  await once(socket, "connect");
  const peer = new JsonRpcPeer(new LineTransport({ input: socket, output: socket }));
  t.after(() => socket.destroy());
  peer.notify("bridge.hello", { userInput: true });
  let newInput: unknown, runState = "RUN_STATE_IDLE", sawRunning!: () => void;
  const running = new Promise<void>(resolve => { sawRunning = resolve; });
  peer.onRequest("conversation.create", params => { newInput = params.prompt; return { conversationId: "new-conversation" }; });
  peer.onRequest("conversation.get", () => {
    if (runState === "RUN_STATE_RUNNING") sawRunning();
    return { state: { runState } };
  });
  peer.onRequest("conversation.transcript", () => ({ size: 0 }));
  peer.onRequest("conversation.nativeTranscriptCursor", () => null);
  const submissions: { asUser: unknown; write: unknown }[] = [];
  let submitted!: () => void, acknowledge!: () => void;
  const sending = new Promise<void>(resolve => { submitted = resolve; });
  const allowSubmitReply = new Promise<void>(resolve => { acknowledge = resolve; });
  t.after(() => acknowledge());
  peer.onRequest("conversation.send", async params => {
    const write = await askHookSocket(host.hookSocketPath, payload(String(params.conversationId), "write_file"));
    submissions.push({ asUser: params.asUser, write: write.decision });
    submitted();
    await allowSubmitReply;
    runState = "RUN_STATE_RUNNING";
    return { submitted: true };
  });

  const launch = { entryPath: root, cwd: root, permissionMode: "read-only" } as const;
  const session = await adapter.openSession({ ...launch, action: "new" });
  t.after(() => session.close());
  const events: HarnessTurnEvent[] = [];
  session.onEvent(event => events.push(event));
  const native = new Promise<string>(resolve => session.onNativeSession?.(resolve));
  assert.equal(adapter.capabilities.interrupt, false);
  assert.equal(session.interrupt, undefined);
  const controller = new AbortController(), reason = new Error("cancelled by caller");
  const pending = assert.rejects(session.send("first", { messageId: "first", signal: controller.signal }), error => error === reason);
  const conversationId = await native;
  await sending;
  assert.equal(newInput, undefined);
  assert.deepEqual(submissions, [{ asUser: true, write: "deny" }]);
  const command = await hookCommand(root);
  assert.equal(JSON.parse(await runHook(command, payload(conversationId, "write_file"))).decision, "deny");
  controller.abort(reason);
  await pending;
  assert.deepEqual(events.find(event => event.type === "turn-failed"),
    { type: "turn-failed", messageId: "first", error: reason.message });
  await session.close();
  const ask = (id: string) => askHookSocket(host.hookSocketPath, payload(id, "write_file"));
  assert.equal((await ask(conversationId)).decision, "deny");
  assert.deepEqual(await ask("independent"), {});
  acknowledge();
  await running;
  assert.equal((await ask(conversationId)).decision, "deny");
  runState = "RUN_STATE_IDLE";
  await releases.mock.calls[0].result;
  assert.deepEqual(await ask(conversationId), {});

  const resumed = await adapter.openSession({ ...launch, action: "resume", nativeSessionId: conversationId, permissionMode: "edits" });
  t.after(() => resumed.close());
  assert.deepEqual(JSON.parse(await runHook(command, payload(conversationId, "write_file"))), { decision: "allow" });
  await resumed.close();
  await releases.mock.calls[1].result;
  assert.equal(await runHook(command, payload(conversationId, "run_command")), "{}\n");
});
