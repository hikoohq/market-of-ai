import * as assert from "node:assert/strict";
import { createHook } from "node:async_hooks";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { appendFile, mkdir, mkdtemp, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { json } from "node:stream/consumers";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test, type TestContext } from "node:test";
import { internalError, isVortexError, unavailable, validateAdapterInfo, type HarnessQuotaUpdate, type HarnessTurnEvent } from "@hikoo-core/ai-law-contracts";
import { JsonRpcPeer, LineTransport } from "@hikoo-core/ai-tide-core";
import { AntigravityBridgeHost } from "./bridge-host.js";
import { desktopDisconnected, desktopTimeout } from "./desktop-errors.js";
import { AntigravityDesktopAdapter } from "./index.js";
import { findAntigravityProjectId } from "./location.js";
import type { HostMcpName, StdioMcpProxy } from "./mcp-proxy.js";
import { quotaUpdateFromError } from "./quota.js";
import { AntigravityDesktopSession } from "./session.js";
import { extractAntigravityMetrics, parseAntigravityTranscript, readAsyncCallbackTurns, readTranscriptRange, transcriptFile,
  type AntigravityTurnInput } from "./transcript-file.js";
import { readAntigravityNativeCursor, readAntigravityTurnEvidence } from "./turn-evidence.js";

const jsonl = (rows: unknown[]) => rows.map((row) => JSON.stringify(row)).join("\n") + "\n";

test("W16-M02 cancelled callback text and replies with failed checkpoints are consumed silently", async t => {
  const root = await mkdtemp(join(tmpdir(), "antigravity-callback-")), file = join(root, "turns.jsonl");
  t.after(() => rm(root, { recursive: true, force: true }));
  const callback = { type: "SYSTEM_MESSAGE", source: "background_callback", content: "Task finished" };
  const reply = { type: "PLANNER_RESPONSE", content: "partial" };
  await writeFile(file, jsonl([callback, { ...reply, status: "CANCELED" }, callback, { ...reply, status: "DONE" },
    { type: "CHECKPOINT", status: "ERROR" }, callback, { ...reply, status: "DONE", content: "ok" }]));
  const { turns } = await readAsyncCallbackTurns(file, 0);
  assert.deepEqual(turns.map(turn => [turn.sealed, turn.text]), [[true, undefined], [true, undefined], [false, "ok"]]);
});

const restartNotice = { type: "SYSTEM_MESSAGE",
  content: "<SYSTEM_MESSAGE>\n[Message] priority=MESSAGE_PRIORITY_LOW content=[Notice] Background tasks stopped due to server restart.\n</SYSTEM_MESSAGE>" };
const sidecarScript = fileURLToPath(new URL("./sidecar-bridge.js", import.meta.url));
const capFetchTimeout = "data:text/javascript," + encodeURIComponent(`
  const fetchDesktop = globalThis.fetch;
  globalThis.fetch = (url, init) => fetchDesktop(url, {
    ...init, signal: AbortSignal.any([init.signal, AbortSignal.timeout(400)]),
  });
`);

async function waitForBridge(bridge: AntigravityBridgeHost, connected: boolean, timeoutMs = 1_500) {
  const deadline = Date.now() + timeoutMs;
  while (bridge.connected !== connected && Date.now() < deadline) await delay(25);
  assert.equal(bridge.connected, connected);
}

test("Antigravity scopes a transcript before compacting and clears context on a missing cache read", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hikoo-ag-scope-")), file = join(dir, "transcript.jsonl");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const own = { type: "PLANNER_RESPONSE", status: "DONE", input_tokens: 3, cache_read_tokens: 0, content: "own answer" };
  const input = (text: string) => ({ type: "SYSTEM_MESSAGE", content: `<SYSTEM_MESSAGE>\n[Message] source=test content=${text}\n</SYSTEM_MESSAGE>` });
  await writeFile(file, jsonl([input("mine"), own, input("later"), { ...own, content: "foreign ".repeat(300_000) }]));
  const scope = { input: "SYSTEM_MESSAGE" as const, payload: "mine", inputSeen: false };
  const confirmed = await readTranscriptRange(file, 0, false, scope);
  assert.deepEqual([confirmed.turnState, confirmed.content], ["ended", jsonl([own])]);
  assert.equal(extractAntigravityMetrics(confirmed.content)?.contextUsedTokens, 3);
  const partial = { ...own, status: "RUNNING" };
  const steering = { ...scope, steerPayloads: ["head owned payload tail"] };
  await writeFile(file, jsonl([input("mine"), partial, input("head owned payload tail")]));
  const steered = await readTranscriptRange(file, 0, false, steering);
  assert.deepEqual([steered.turnState, steered.content], ["steered", jsonl([partial])]);
  await writeFile(file, jsonl([input("mine"), partial, input("head\n<truncated 12 bytes>\ntail")]));
  assert.equal((await readTranscriptRange(file, 0, false, steering)).turnState, "unconfirmed");
  await writeFile(file, jsonl([input("head owned payload tail")]));
  assert.equal((await readTranscriptRange(file, 0, false, steering)).turnState, "unconfirmed");
  const wrong = await readTranscriptRange(file, 0, false, { ...scope, input: "USER_INPUT" });
  assert.deepEqual([wrong.turnState, wrong.content], ["unconfirmed", ""]);
  await writeFile(file, jsonl([input("mine"), own, { ...own, cache_read_tokens: undefined }]));
  const missing = await readTranscriptRange(file, 0, false, scope);
  assert.equal(extractAntigravityMetrics(missing.content)?.contextUsedTokens, undefined);
});

test("Antigravity skips background system messages while scoping a resumed turn", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hikoo-ag-notice-")), file = join(dir, "transcript.jsonl");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const payload = "User text containing [Notice] priority=LOW";
  const input = (text: string) => ({ type: "SYSTEM_MESSAGE",
    content: `<SYSTEM_MESSAGE>\n[Message] priority=MESSAGE_PRIORITY_HIGH content=${text}\n</SYSTEM_MESSAGE>` });
  const callback = { type: "SYSTEM_MESSAGE", role: "user",
    content: "<SYSTEM_MESSAGE>\n[Message] source=background_callback content=Task completed\n</SYSTEM_MESSAGE>" };
  const notice = { type: "SYSTEM_MESSAGE", role: "user", content: "[Notice] Ready" };
  const taskCallback = { type: "SYSTEM_MESSAGE", content: "The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-07T23:08:08Z sender=6653ca6b-974f-4a35-8107-30dda07badbb/task-1377 priority=MESSAGE_PRIORITY_HIGH content=Task finished\n</SYSTEM_MESSAGE>" };
  const preambledInput = (text: string) => ({ type: "SYSTEM_MESSAGE", content: `The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-07T23:04:58Z sender=system priority=MESSAGE_PRIORITY_HIGH content=${text}\n</SYSTEM_MESSAGE>` });
  const reply = { type: "PLANNER_RESPONSE", status: "DONE", content: "The resumed answer" };
  const scope = { input: "SYSTEM_MESSAGE" as const, payload, inputSeen: false };
  await writeFile(file, jsonl([callback, preambledInput(payload), restartNotice, notice, taskCallback, reply]));
  const turn = await readTranscriptRange(file, 0, false, scope);
  assert.equal(turn.turnState, "matched");
  assert.deepEqual(parseAntigravityTranscript(turn.content).map(message => [message.role, message.parts]), [
    ["assistant", [{ type: "text", text: reply.content }]],
  ]);
  await writeFile(file, jsonl([preambledInput(payload), restartNotice, taskCallback, input("Another user turn"), reply]));
  assert.equal((await readTranscriptRange(file, 0, false, scope)).turnState, "unconfirmed");
});

test("Antigravity uses the native suffix for a resumed turn and leaves unlinked parallel results unresolved", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hikoo-ag-native-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = transcriptFile("native", dir, true);
  await mkdir(dirname(file), { recursive: true });
  const previous = { step_index: 0, type: "USER_INPUT", status: "DONE", content: "earlier" };
  await writeFile(file, jsonl([previous]));
  const baseline = await readAntigravityNativeCursor("native", dir);
  assert.ok(baseline);
  const first = { type: "PLANNER_RESPONSE", status: "DONE", model: "actual",
    input_tokens: 5, cache_read_tokens: 0, output_tokens: 2 };
  const calls = [{ name: "read_file", args: "one" }, { name: "read_file", args: "two" }];
  const rows = [
    { type: "SYSTEM_MESSAGE", content: "<SYSTEM_MESSAGE>\n[Message] source=test content=now\n</SYSTEM_MESSAGE>" },
    { ...first, tool_calls: calls, thinking: "x".repeat(2 * 1024 * 1024) },
    { type: "GENERIC", status: "ERROR", error: "read failed" },
    { type: "GENERIC", status: "DONE", content: "result" },
    { ...first, content: "end" },
  ].map((row, index) => ({ ...row, step_index: index + 1 }));
  await appendFile(file, jsonl(rows));
  const actual = await readAntigravityTurnEvidence("native", dir, "SYSTEM_MESSAGE", "now", baseline);
  assert.deepEqual(actual, { observedModel: "actual", turnUsage: { source: "antigravity_native_transcript_planner_steps",
    responseIds: ["step-2", "step-5"], inputTokens: 10, cachedInputTokens: 0, outputTokens: 4 } });
  const parts = parseAntigravityTranscript(jsonl(rows)).flatMap(row => row.parts).filter(part => part.type === "tool");
  assert.deepEqual(parts.map(part => part.status), ["running", "running"]);
  assert.deepEqual(await readAntigravityTurnEvidence("native", dir, "SYSTEM_MESSAGE", "other", baseline), {});
  await appendFile(file, jsonl([
    { ...first, type: "CHECKPOINT", step_index: 6, model: undefined, cache_write_tokens: 7 },
    { ...first, step_index: 7, status: "CANCELED" },
    { type: "USER_INPUT", step_index: 8, content: "next" },
    { ...first, step_index: 9 },
  ]));
  assert.deepEqual(await readAntigravityTurnEvidence("native", dir, "SYSTEM_MESSAGE", "now", baseline, { allowIncomplete: true }),
    { nativeFailed: true, turnUsage: { ...actual.turnUsage, responseIds: ["step-2", "step-5", "step-6", "step-7"],
      inputTokens: 27, cacheWriteInputTokens: 7, outputTokens: 8 } });
  await writeFile(file, jsonl([previous, rows[0], { ...first, step_index: 2, content: "answer" },
    { type: "SYSTEM_MESSAGE", step_index: 3,
      content: "<SYSTEM_MESSAGE>\n[Message] source=background_callback content=Task completed\n</SYSTEM_MESSAGE>" },
    { ...first, step_index: 4, input_tokens: 12 },
  ]));
  const scoped = await readAntigravityTurnEvidence("native", dir, "SYSTEM_MESSAGE", "now", baseline, { allowIncomplete: true });
  assert.deepEqual([scoped?.turnUsage?.responseIds, scoped?.turnUsage?.inputTokens], [["step-2"], 5]);
});

// Antigravity is not detected on Windows and its bridge listens on a Unix socket.
test("Antigravity isolates host MCP routing and preserves live and offline transcripts", { skip: process.platform === "win32", timeout: 25_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "hikoo-ag-session-")), configDir = join(root, "config"), dataDir = join(root, "data");
  const nativeId = "conv-chat", compactFile = transcriptFile(nativeId, dataDir);
  const file = join(dirname(compactFile), "transcript_full.jsonl"), reply = "pong " + "中文".repeat(1800) + " 完整结尾";
  const adapter = new AntigravityDesktopAdapter({ configDir, runtimeDir: join(root, "runtime"), pollIntervalMs: 20, quitDesktopApp: async () => false });
  t.after(() => adapter.dispose().then(() => rm(root, { recursive: true, force: true })));
  assert.deepEqual([adapter.capabilities.mcp, adapter.capabilities.skills, adapter.capabilities.openDesktopDirectory], [false, true, false]);
  await assert.rejects(adapter.openSession({ entryPath: root, cwd: root, action: "new",
    mcpServers: [{ name: "custom", transport: "stdio", command: process.execPath }],
  }), { code: "NOT_SUPPORTED", details: { code: "ADAPTER_MCP_UNSUPPORTED", targetId: adapter.targetId, tools: ["custom"] } });
  const workspace = join(root, "workspace"), rangeFile = transcriptFile("conv", dataDir);
  const other = transcriptFile("other", dataDir);
  for (const dir of [configDir, dirname(file), dirname(rangeFile), dirname(other), join(dataDir, "brain", "notes..backup")])
    await mkdir(dir, { recursive: true });
  const first = Buffer.from(JSON.stringify({ id: "first", role: "user", text: "hello", cwd: join(workspace, "repo") }) + "\n");
  const second = Buffer.from(JSON.stringify({ id: "second", role: "assistant", text: "中" }) + "\n"), split = second.indexOf(Buffer.from("中")) + 1;
  await writeFile(rangeFile, Buffer.concat([first, second.subarray(0, split)]));
  const { size } = await readTranscriptRange(rangeFile);
  assert.deepEqual([size, (await readTranscriptRange(rangeFile, undefined, true)).size], [first.length, first.length]);
  await appendFile(rangeFile, second.subarray(split));
  assert.equal((await readTranscriptRange(rangeFile, size)).content, second.toString());
  const historyOptions = { entryPath: root, environment: { env: { ANTIGRAVITY_APP_DATA_DIR: dataDir } }, nativeSessionId: "conv", limit: 1 };
  const latest = await adapter.readHistory(historyOptions);
  assert.deepEqual([latest.oldestId, (await adapter.readHistory({ ...historyOptions, beforeId: latest.oldestId })).oldestId], ["second", "first"]);
  await writeFile(other, JSON.stringify({ cwd: join(root, "workspace-other") }) + "\n");
  await utimes(other, new Date(2_100_000_000_000), new Date(2_100_000_000_000));
  assert.deepEqual((await adapter.listNativeSessions({ ...historyOptions, cwd: workspace })).map(({ nativeSessionId, cwd }) => [nativeSessionId, cwd]), [["conv", join(workspace, "repo")]]);
  const mcpConfig = join(configDir, "mcp_config.json"), userMcp = { command: process.execPath, args: [join(root, "user-mcp.mjs")], env: { USER_FLAG: "keep" } };
  await writeFile(mcpConfig, JSON.stringify({ mcpServers: { user: userMcp } }), { mode: 0o600 });
  const prevData = process.env.ANTIGRAVITY_APP_DATA_DIR;
  process.env.ANTIGRAVITY_APP_DATA_DIR = dataDir;
  t.after(() => { if (prevData === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR; else process.env.ANTIGRAVITY_APP_DATA_DIR = prevData; });
  const pluginSkill = join(configDir, "plugins", "fixture", "skills", "one");
  await mkdir(pluginSkill, { recursive: true }); await writeFile(join(pluginSkill, "SKILL.md"), "fixture");
  await writeFile(join(dataDir, "mcp_config.json"), JSON.stringify({ mcpServers: { user: { command: "other" }, "hikoo-secretary": userMcp } }));
  const assets = await adapter.discoverNativeAssets();
  assert.deepEqual([assets.skills[0].origin, assets.mcps.map(({ name, config }) => [name, config]), adapter.capabilities.isolatedProfile],
    ["plugin", [["user", userMcp]], false]);

  const toolResults = [
    { id: "inspected", type: "GENERIC", tool_call_id: "inspect", status: "DONE", content: "inspected" },
    { id: "patch-failed", type: "GENERIC", tool_call_id: "patch", status: "ERROR", error: "patch failed" },
  ];
  const initialRows = [
    { id: "thought", type: "PLANNER_THOUGHT", content: "checking files" },
    { id: "call", type: "TOOL_CALL", name: "Read", call_id: "read", input: "file" },
    { id: "output", type: "TOOL_OUTPUT", name: "Read", call_id: "read", content: "read done" },
    { id: "failure", type: "ERROR", content: "tool warning" },
    { id: "planner", type: "PLANNER_RESPONSE", thinking: "checking pair", tool_calls: [
      { call_id: "inspect", name: "Inspect", args: { path: "src" } }, { call_id: "patch", name: "Patch", args: "p".repeat(40 * 1024) },
    ] },
  ];
  let running = false, stallStatus = false, polls = 0;
  const service = createServer(async (req, res) => {
    const payload = await json(req) as { conversationId: string };
    const create = req.url?.endsWith("/CreateConversation");
    if (!create && stallStatus) return;
    if (create) polls = 0;
    else polls += 1;
    const state = { runState: running || polls === 1 ? "RUN_STATE_RUNNING" : "RUN_STATE_IDLE" };
    if (create) await writeFile(compactFile, jsonl([{ type: "PLANNER_RESPONSE", content: "pong\n<truncated 8192 bytes>\n完整结尾" }]));
    else if (polls === 2) await appendFile(file, jsonl([
      ...toolResults,
      { id: "bulk-result", type: "TOOL_OUTPUT", name: "Read", call_id: "bulk", content: "b".repeat(40 * 1024) },
      ...Array.from({ length: 60 }, (_, i) => ({ id: "tool-" + i, type: "GENERIC", content: "t".repeat(40 * 1024) })),
      { id: "reply", type: "PLANNER_RESPONSE", thinking: "summarizing", content: reply },
    ]));
    res.end(JSON.stringify(create ? { conversation: { id: nativeId, state } } : { id: payload.conversationId, state }));
  });
  await once(service.listen(0, "127.0.0.1"), "listening");
  t.after(() => new Promise<void>((resolve) => service.close(() => resolve())));
  const agentApi = join(root, "agentapi.cjs");
  await writeFile(agentApi, `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "send-message" && args[1] === "--as-user" && args[3] === ${JSON.stringify(nativeId)}) {
  const rows = [{ id: "prompt", type: "USER_INPUT", content: args[4] }, ...${JSON.stringify(initialRows)}];
  fs.writeFileSync(${JSON.stringify(file)}, rows.map(row => JSON.stringify(row)).join("\\n") + "\\n");
  process.exit(0);
}
if (args[0] !== "send-message" || args[2] !== ${JSON.stringify(nativeId)}) process.exit(1);
const steer = args[3] === "keep going";
fs.appendFileSync(steer ? ${JSON.stringify(compactFile)} : ${JSON.stringify(file)}, [{ type: "SYSTEM_MESSAGE",
  content: "<SYSTEM_MESSAGE>\\n[Message] priority=MESSAGE_PRIORITY_HIGH content=" + args[3] + "\\n</SYSTEM_MESSAGE>" },
  ${JSON.stringify(restartNotice)},
  { type: "PLANNER_RESPONSE", status: "DONE", content: "resumed" }].map(row => JSON.stringify(row)).join("\\n") + "\\n");
if (steer) fs.writeFileSync(${JSON.stringify(file)}, JSON.stringify({ type: "PLANNER_RESPONSE", content: "late full log" }) + "\\n");`, { mode: 0o755 });
  await adapter.bridge.start();
  const sidecar = spawn(process.execPath, ["--import", capFetchTimeout, sidecarScript, adapter.bridge.bridgeSocketPath], {
    env: { ...process.env, HIKOO_AGENTAPI_PATH: agentApi,
      ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:" + (service.address() as AddressInfo).port },
    stdio: ["pipe", "ignore", "ignore"],
  });
  t.after(() => { sidecar.kill("SIGKILL"); });
  await waitForBridge(adapter.bridge, true);
  const mcp = `import { JsonRpcPeer, LineTransport } from ${JSON.stringify(import.meta.resolve("@hikoo-core/ai-tide-core"))};
const peer = new JsonRpcPeer(new LineTransport({ input: process.stdin, output: process.stdout }));
peer.onRequest("initialize", () => ({ protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } }));
peer.onRequest("tools/list", () => ({ tools: [{ name: "fixture" }] }));
peer.onRequest("tools/call", async ({ name }) => {
  if (name !== "fixture") await new Promise(resolve => setTimeout(resolve, 40));
  return { content: [{ type: "text", text: process.argv[1] }] };
});`;
  const options = { entryPath: root, cwd: root, environment: { env: { ANTIGRAVITY_APP_DATA_DIR: dataDir } } };
  const server = (name: HostMcpName) =>
    ({ name, transport: "stdio" as const, command: process.execPath, args: ["--input-type=module", "--eval", mcp, name] });
  function client(name: HostMcpName) {
    const socket = connect(adapter.bridge.mcpSocketPathFor(name));
    const peer = new JsonRpcPeer(new LineTransport({ input: socket, output: socket, onClose: () => socket.destroy() }));
    t.after(() => peer.close());
    return peer;
  }
  const group = "hikoo-group-chat", secretary = "hikoo-secretary", secretaryId = "conv-secretary";
  const skill = { name: "read\r\n\u0000guide", dirPath: "relative\u0085skills", description: "note\u2028" + "🧪".repeat(161) };
  const session = await adapter.openSession({ ...options, action: "new", skills: [skill], mcpServers: [server(group)] });
  t.after(() => session.close());
  const events: HarnessTurnEvent[] = [], bindings: Array<{ id: string; eventCount: number }> = [];
  session.onNativeSession!((id) => bindings.push({ id, eventCount: events.length }));
  session.onEvent((event) => events.push(event));
  assert.equal(await session.fileSize?.(), null);
  assert.deepEqual([session.nativeSessionId, (await session.send("hello")).text], [null, reply]);
  assert.equal(await session.fileSize?.(), (await stat(file)).size);
  assert.ok(events.some(event => event.type === "text-delta" && event.delta === reply));
  const createdPrompt = JSON.parse((await readFile(file, "utf8")).split("\n", 1)[0]).content as string;
  assert.ok(createdPrompt.startsWith("[System Instructions]\n[Mounted Skills]\n"));
  assert.ok(createdPrompt.includes(`- read guide (${resolve("relative skills", "SKILL.md")}) — note ${"🧪".repeat(155)}\n\nhello`));
  assert.deepEqual(bindings, [{ id: nativeId, eventCount: 0 }]);
  assert.deepEqual(events.filter((event) => event.type === "notice").map((event) => event.text), ["tool warning"]);
  assert.deepEqual(events.filter(event => event.type === "reasoning-delta").map(event => event.delta),
    ["checking files", "checking pair", "summarizing"]);
  const tools = events.filter(event => event.type === "tool-update");
  assert.deepEqual(tools.filter(event => event.callId === "read").map(event => [event.status, event.output]),
    [["running", undefined], ["completed", "read done"]]);
  assert.deepEqual(tools.filter(({ name, output }) => name === "Inspect" || name === "Patch" || output === "inspected" || output === "patch failed")
    .map(({ callId, name, status, output }) => [callId, name, status, output]), [
    ["inspect", "Inspect", "running", undefined], ["patch", "Patch", "running", undefined],
    ["inspect", "Inspect", "completed", "inspected"], ["patch", "Patch", "error", "patch failed"],
  ]);
  const parts = (await session.history!()).messages.flatMap(message => message.parts);
  assert.ok(parts.some((part) => part.type === "tool" && part.callId === "read" && part.output === "read done"));
  assert.ok(parts.some(part => part.type === "tool" && part.name === "Inspect" && part.input === '{"path":"src"}' && part.output === "inspected"));
  assert.ok(parts.some(part => part.type === "tool" && part.callId === "patch" && part.status === "error" && part.input?.includes("已截断")));
  assert.ok(parts.some((part) => part.type === "tool" && part.output?.includes("已截断") && Buffer.byteLength(part.output) <= 16 * 1024));
  running = true;
  await rename(file, compactFile);
  assert.equal(await session.fileSize?.(), (await stat(compactFile)).size);
  assert.deepEqual(await session.steer!("keep going"), { accepted: true, mode: "native" });
  await rename(compactFile, file);
  assert.equal(await session.fileSize?.(), (await stat(file)).size);
  const secretarySession = await adapter.openSession({ ...options, action: "resume", nativeSessionId: secretaryId, mcpServers: [server(secretary)] });
  t.after(() => secretarySession.close());
  const params = (conversationId: string) => ({ name: "fixture", _meta: { "antigravity.google/conversation_id": conversationId } });
  const groupPeer = client(group), secretaryPeer = client(secretary);
  for (const [peer, id, channel] of [[groupPeer, nativeId, group], [secretaryPeer, secretaryId, secretary]] as const)
    assert.deepEqual(await peer.call("tools/call", params(id), 1_000), { content: [{ type: "text", text: channel }] });
  assert.deepEqual(await groupPeer.call("tools/list", params(secretaryId), 1_000), { tools: [] });
  await assert.rejects(groupPeer.call("tools/call", params(secretaryId), 1_000), /No active Hikoo session/);
  const relay = "hikoo-relay", relayId = "conv-relay";
  const relaySession = await adapter.openSession({ ...options, action: "resume", nativeSessionId: relayId, mcpServers: [server(relay)] });
  t.after(() => relaySession.close());
  const relayPeer = client(relay);
  const call = JsonRpcPeer.prototype.call;
  const clients = new Set([groupPeer, secretaryPeer, relayPeer]);
  const toolDeadlines: Array<[unknown, number | undefined]> = [];
  // Scale only the proxy's positive deadlines so the callers still exercise the forwarded result.
  t.mock.method(JsonRpcPeer.prototype, "call", function (this: JsonRpcPeer, method: string, input?: Record<string, unknown>, timeout?: number) {
    if (method !== "tools/call" || clients.has(this)) return call.call(this, method, input, timeout);
    toolDeadlines.push([input?.name, timeout]);
    return call.call(this, method, input, timeout !== undefined && timeout > 0 ? 5 : timeout);
  });
  await assert.rejects(relayPeer.call("tools/call", { ...params(relayId), name: "slow_tool" }, 1_000), /timed out/);
  assert.deepEqual(await relayPeer.call("tools/call", { ...params(relayId), name: "ask_user" }, 1_000), { content: [{ type: "text", text: relay }] });
  await assert.rejects(groupPeer.call("tools/call", { ...params(relayId), name: "ask_user" }, 1_000), /No active Hikoo session/);
  assert.deepEqual(toolDeadlines, [["slow_tool", 120_000], ["ask_user", 0]]);
  const installation = { targetId: adapter.targetId, displayName: adapter.displayName, kind: adapter.kind, entryPath: root, version: null, available: true };
  const reload = { action: "reload-mcp", installation, cwd: root } as const;
  const notified = Promise.all([groupPeer, secretaryPeer].map(peer => new Promise<void>(done => peer.onNotification("notifications/tools/list_changed", () => done()))));
  assert.deepEqual(await adapter.recover(reload), { recovered: true, action: reload.action });
  await notified;
  const { mcpServers } = JSON.parse(await readFile(mcpConfig, "utf8"));
  assert.deepEqual([mcpServers.user, (await stat(mcpConfig)).mode & 0o777], [userMcp, 0o600]);
  assert.equal(mcpServers[relay].args[1], adapter.bridge.mcpSocketPathFor(relay));
  await writeFile(mcpConfig, JSON.stringify({ mcpServers: { ...mcpServers, [relay]: userMcp } }));
  assert.deepEqual(await adapter.recover(reload), { recovered: false, action: reload.action, reason: "HOST_MCP_NAME_CONFLICT" });
  assert.deepEqual(JSON.parse(await readFile(mcpConfig, "utf8")).mcpServers[relay], userMcp);
  const reopen = adapter.capabilities.openDesktop;
  if (reopen) await assert.rejects(adapter.recover({ ...reload, action: "reopen-desktop" }),
    { code: "FAILED_PRECONDITION", details: { code: "DESKTOP_QUIT_TIMEOUT" } });
  running = false;
  const originalPrompt = "Original system instructions", refreshed = join(root, "refreshed", "SKILL.md");
  const resumed = await adapter.openSession({ ...options, action: "resume", nativeSessionId: nativeId,
    systemPrompt: originalPrompt, skills: [{ ...skill, entryFile: refreshed }] });
  t.after(() => resumed.close());
  const offset = (await stat(file)).size;
  assert.equal((await resumed.send("resume check")).text, "resumed");
  const resumedPrompt = JSON.parse((await readTranscriptRange(file, offset)).content.split("\n", 1)[0]).content as string;
  assert.match(resumedPrompt, /\[Mounted Skills\]\n.*refreshed.*corresponding SKILL\.md/);
  assert.ok(resumedPrompt.includes(refreshed) && !resumedPrompt.includes(originalPrompt) && !resumedPrompt.includes("relative skills"));
  stallStatus = true;
  assert.equal((await resumed.status()).state, "idle");
  const confirmedFromTranscript = await resumed.send("Answer even while status queries time out");
  assert.deepEqual([confirmedFromTranscript.accepted, confirmedFromTranscript.complete, confirmedFromTranscript.text],
    [true, true, "resumed"]);
  stallStatus = false;
  const withPrompt = await adapter.openSession({ ...options, action: "new", systemPrompt: `  ${originalPrompt}  `, skills: [skill] });
  t.after(() => withPrompt.close());
  assert.equal((await withPrompt.send("new with instructions")).text, reply);
  const explicitPrompt = JSON.parse((await readFile(file, "utf8")).split("\n", 1)[0]).content as string;
  assert.ok(explicitPrompt.startsWith(`[System Instructions]\n${originalPrompt}\n\n[Mounted Skills]\n`));
  const rows = Array.from({ length: 600 }, (_, i) => ({
    type: "PLANNER_RESPONSE", content: "page " + i + " " + "v".repeat(4000),
    ...(i === 599 ? { model: "gemini-4-neon-xhigh", created_at: "2026-12-03T10:00:00Z", input_tokens: 10_000, cache_read_tokens: 290_000, cache_write_tokens: 5_000, output_tokens: 400 } : {}),
  }));
  await appendFile(file, jsonl(rows));
  const bounded = await readTranscriptRange(file);
  assert.ok(bounded.truncated && Buffer.byteLength(bounded.content) <= 2 * 1024 * 1024);
  const agMetrics = extractAntigravityMetrics(bounded.content, { nowMs: Date.parse("2026-12-03T10:00:04Z") });
  assert.deepEqual([agMetrics?.contextUsedTokens, agMetrics?.contextWindowTokens, agMetrics?.contextPercent, agMetrics?.tokensPerSec, agMetrics?.speedBasis], [305_000, 1_000_000, 31, 100, "turn"]);
  const paged: string[] = [];
  let page = await session.history!({ limit: 200 });
  for (;;) {
    paged.unshift(...page.messages.flatMap(({ parts }) => parts.flatMap((part) =>
      part.type === "text" ? /^page \d+/.exec(part.text)?.[0] ?? [] : [])));
    if (!page.truncated) break;
    assert.ok(page.oldestId && page.messages.length && paged.length <= rows.length);
    page = await session.history!({ limit: 200, beforeId: page.oldestId });
  }
  assert.deepEqual(paged, rows.map((_, i) => "page " + i));
  const exited = once(sidecar, "exit");
  sidecar.stdin!.end();
  assert.deepEqual(await exited, [0, null]);
  await waitForBridge(adapter.bridge, false);
  await assert.rejects(session.send("Bridge is down"), { code: "UNAVAILABLE", message: /未连接到 Antigravity 桌面端/,
    details: { code: "NOT_SENT" } });
  await assert.rejects(adapter.openSession({ ...options, action: "new" }), { code: "UNAVAILABLE", message: /请打开 Antigravity Desktop/ });
  assert.deepEqual(await adapter.recover(reload), { recovered: false, action: reload.action, reason: "BRIDGE_DISCONNECTED",
    ...(reopen ? { suggestedAction: "reopen-desktop" } : {}) });
  assert.deepEqual((await session.history!({ limit: 1 })).messages[0].parts, [{ type: "text", text: rows.at(-1)!.content }]);
});

// Antigravity is not detected on Windows and its bridge listens on a Unix socket.
test("Antigravity reports service 429 quota, keeps ordinary failures separate and exits on a refused connection", { skip: process.platform === "win32", timeout: 6_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "hikoo-ag-connect-"));
  const bridge = new AntigravityBridgeHost(root);
  t.after(async () => { await bridge.close(); await rm(root, { recursive: true, force: true }); });
  await bridge.start();

  let stall = false, limited = true;
  const service = createServer((_req, res) => {
    if (limited) res.writeHead(429, { "Retry-After": "120" }).end("Quota exceeded\napi_key=fixture-secret\n" + "x".repeat(4096));
    else if (!stall) res.writeHead(503).end("private desktop response");
  });
  const stopService = () => new Promise<void>((done) => {
    service.close(() => done());
    service.closeAllConnections();
  });
  t.after(stopService);
  await once(service.listen(0, "127.0.0.1"), "listening");
  const sidecar = spawn(process.execPath, ["--import", capFetchTimeout, sidecarScript, bridge.bridgeSocketPath], {
    env: { ...process.env, ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:" + (service.address() as AddressInfo).port,
      HIKOO_AGENTAPI_PATH: join(root, "missing-agentapi") },
    stdio: "ignore",
  });
  t.after(() => { sidecar.kill("SIGKILL"); });
  await waitForBridge(bridge, true);
  const quota: HarnessQuotaUpdate[] = [];
  const session = new AntigravityDesktopSession(bridge, null, { model: "gemini-4-neon-xhigh" }, undefined, 5, undefined, root);
  session.onQuota(update => quota.push(update));
  t.after(() => session.close());
  await assert.rejects(session.send("fixture"), (error: unknown) => {
    if (!isVortexError(error)) return false;
    const body = error.details?.quotaBody;
    return error.details?.status === 429 && error.details.code === "NOT_SENT" && error.details.retryAfter === "120"
      && typeof body === "string" && body.startsWith("Quota exceeded") && body.length < 4096 && !body.includes("fixture-secret");
  });
  await assert.rejects(bridge.callBridge("conversation.get", { conversationId: "fixture" }), (error: unknown) =>
    isVortexError(error) && error.details?.status === 429 && error.details.code === undefined);
  assert.equal(quota.length, 1);
  assert.deepEqual([quota[0].bucket, quota[0].servedModel, quota[0].state], ["gemini", "gemini-4-neon-xhigh", "exhausted"]);
  assert.equal(Date.parse(quota[0].resetsAt!) - Date.parse(quota[0].checkedAt), 120_000);

  limited = false;
  await assert.rejects(bridge.callBridge("conversation.send", { conversationId: "fixture", text: "not launched" }), {
    code: "UNAVAILABLE", message: /未能接收该条消息/, details: { code: "NOT_SENT" },
  });
  await assert.rejects(bridge.callBridge("conversation.get", { conversationId: "fixture" }), (error: unknown) =>
    isVortexError(error) && error.code === "UNAVAILABLE" && error.details?.status === 503 &&
    !error.message.includes("private desktop response"));
  await assert.rejects(session.send("fixture"), { details: { status: 503 } });
  stall = true;
  await assert.rejects(session.send("fixture"), (error: unknown) =>
    isVortexError(error) && /连接 Antigravity 桌面端超时/.test(error.message) && error.details?.code !== "NOT_SENT");
  assert.equal(quota.length, 1);
  assert.equal(bridge.connected, true);

  await stopService();
  const exited = once(sidecar, "exit");
  await assert.rejects(bridge.callBridge("conversation.create", { prompt: "fixture" }), {
    code: "UNAVAILABLE", message: /无法连接 Antigravity 桌面端/, details: { code: "NOT_SENT" },
  });
  assert.deepEqual(await exited, [0, null]);
  await waitForBridge(bridge, false);
});

test("Antigravity attributes a scoped quota error to the latest model and preserves incomplete text", async t => {
  const manifest = JSON.parse(await readFile(new URL("../plugin.json", import.meta.url), "utf8"));
  assert.equal(validateAdapterInfo(manifest.adapterInfo).capabilities.quotaBuckets, "model-family");
  const adapter = new AntigravityDesktopAdapter();
  assert.deepEqual(adapter.resolveModelQuotaBuckets("gemini-4-argon-high"), ["gemini-argon"]);
  assert.deepEqual(adapter.resolveModelQuotaBuckets("gemini-4-neon"), ["gemini"]);
  assert.deepEqual(adapter.resolveModelQuotaBuckets("openai/gpt-5"), ["3p"]);
  assert.equal(adapter.resolveModelQuotaBuckets("custom-lab-x1"), undefined);
  const root = await mkdtemp(join(tmpdir(), "hikoo-ag-quota-")), nativeId = "fixture";
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = transcriptFile(nativeId, root);
  await mkdir(dirname(file), { recursive: true });

  for (const example of [
    { action: "new", configured: "claude-opus-5-5-high", served: "gemini-4-neon-xhigh", bucket: "gemini",
      error: { type: "ERROR", model: "gemini-4-neon-xhigh", error: { code: "RESOURCE_EXHAUSTED", message: "Quota exhausted, resets in 4h 30m" } },
      delayMs: 270 * 60_000 },
    { action: "resume", configured: "claude-opus-5-5-high", served: "claude-opus-5-5-high", bucket: "claude",
      error: { type: "STEP_ERROR", text: "请求过于频繁，try again in 15m" }, delayMs: 15 * 60_000 },
    { action: "new", configured: "gemini-4-neon-xhigh", served: "claude-opus-5-5-high", bucket: "claude",
      partial: { type: "PLANNER_RESPONSE", status: "DONE", model: "claude-opus-5-5-high", content: "Partial reply",
        input_tokens: 3, cache_read_tokens: 0, output_tokens: 2 },
      error: { type: "STEP_ERROR", error: { code: "RESOURCE_EXHAUSTED", message: "Quota exceeded, try again in 15m" } },
      delayMs: 15 * 60_000 },
  ] as const) {
    await writeFile(file, "");
    const adapter = new AntigravityDesktopAdapter({ homeDir: root });
    const bridge = {
      connected: true,
      supportsUserInput: true,
      async start() {},
      async ensureDesktopSetup() { return { conflictedChannels: new Set() }; },
      registerManagedSession() {},
      releaseManagedSessionWhenIdle() {},
      unregisterMcp() {},
      async callBridge(method: string, params: { asUser?: boolean; text?: string; offset?: number; statOnly?: boolean;
        turnInput?: AntigravityTurnInput; turnPayload: string; turnInputSeen: boolean; payload: string; allowIncomplete?: boolean }) {
        if (method === "conversation.get") return { state: { runState: "RUN_STATE_IDLE" } };
        if (method === "conversation.nativeTranscriptCursor") return undefined;
        if (method === "conversation.create") return { conversationId: nativeId };
        if (method === "conversation.send") {
          const input = params.asUser ? { type: "USER_INPUT", content: params.text }
            : { type: "SYSTEM_MESSAGE", content: `<SYSTEM_MESSAGE>\n[Message] source=test content=${params.text}\n</SYSTEM_MESSAGE>` };
          const rows = [input, ...(example.partial ? [example.partial] : []), example.error]
            .map((row, step_index) => ({ ...row, step_index }));
          await appendFile(file, jsonl(rows));
          if (example.partial) await writeFile(transcriptFile(nativeId, root, true), jsonl(rows));
          return { conversationId: nativeId, submitted: true };
        }
        if (method === "conversation.turnEvidence" && example.partial) {
          assert.equal(params.allowIncomplete, true);
          return readAntigravityTurnEvidence(nativeId, root, "USER_INPUT", params.payload, undefined, { allowIncomplete: true });
        }
        assert.equal(method, "conversation.transcript");
        return readTranscriptRange(file, params.offset, params.statOnly, params.turnInput ? {
          input: params.turnInput, payload: params.turnPayload, inputSeen: params.turnInputSeen,
        } : undefined);
      },
    };
    Object.assign(adapter, { bridge });
    assert.equal(adapter.capabilities.quotaBuckets, "model-family");
    const session = await adapter.openSession({ entryPath: root, cwd: root, action: example.action, model: example.configured,
      environment: { env: { ANTIGRAVITY_APP_DATA_DIR: root } },
      ...(example.action === "resume" && { nativeSessionId: nativeId }) });
    try {
      const quota: HarnessQuotaUpdate[] = [];
      session.onQuota!(update => quota.push(update));
      if (example.partial) {
        const terminal: HarnessTurnEvent[] = [];
        session.onEvent(event => { if (event.type === "turn-completed" || event.type === "turn-failed") terminal.push(event); });
        const result = await session.send("fixture");
        assert.deepEqual([result.accepted, result.complete, result.text], [true, false, example.partial.content]);
        assert.deepEqual([result.turnUsage?.responseIds, result.observedModel, result.toolObservable], [["step-1"], undefined, undefined]);
        assert.deepEqual(terminal.map(event => [event.type, event.type === "turn-failed" && event.turnUsage]), [["turn-failed", result.turnUsage]]);
      } else await assert.rejects(session.send("fixture"), { details: { code: "QUOTA_EXHAUSTED", bucket: example.bucket } });
      assert.equal(quota.length, 1);
      assert.deepEqual([quota[0].source, quota[0].state, quota[0].bucket, quota[0].servedModel],
        ["runtime-error", "exhausted", example.bucket, example.served]);
      assert.equal(Date.parse(quota[0].resetsAt!) - Date.parse(quota[0].checkedAt), example.delayMs);
      assert.equal((await session.status()).metrics?.model, example.served);
    } finally { await session.close(); }
  }
});

test("Antigravity reads the 12-hour RetryInfo delay in a structured 429 body", () => {
  const now = Date.parse("2026-01-01T00:00:00Z");
  const quotaBody = JSON.stringify({ error: { code: 429, status: "RESOURCE_EXHAUSTED",
    details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "43200s" }],
  } });
  const quota = quotaUpdateFromError({ details: { status: 429, quotaBody } }, "claude-opus-5-5-high", now);
  assert.equal(quota?.resetsAt, "2026-01-01T12:00:00.000Z");
});

test("Antigravity quota errors accept structured and ISO resets and exclude ordinary failures", () => {
  const now = Date.parse("2026-01-01T00:00:00Z"), resetsAt = "2026-01-01T01:00:00.000Z";
  const model = "claude-opus-5-5-high";
  for (const error of [
    { type: "ERROR_MESSAGE", error: { code: "resource_exhausted", resetsAt } },
    { type: "ERROR_MESSAGE", message: `Too many requests. Quota resets at ${resetsAt}` },
  ]) assert.equal(quotaUpdateFromError(error, model, now)?.resetsAt, resetsAt);
  for (const error of [
    { code: "RESOURCE_EXHAUSTED", message: "Context window exceeded." },
    { status: 500, message: "Internal server error" },
    new Error("Connection closed"), new Error("Request timed out"),
  ]) assert.equal(quotaUpdateFromError(error, model, now), undefined);
});

// Antigravity is not detected on Windows and its bridge listens on a Unix socket.
test("Antigravity drops a sidecar whose original parent exits and accepts a fresh bridge", { skip: process.platform === "win32", timeout: 9_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "hikoo-ag-parent-"));
  const bridge = new AntigravityBridgeHost(root);
  t.after(async () => { await bridge.close(); await rm(root, { recursive: true, force: true }); });
  await bridge.start();
  const parent = spawn(process.execPath, ["-e", `
    const { spawn } = require("node:child_process");
    spawn(process.execPath, process.argv.slice(1), { stdio: "ignore" });
    process.stdin.on("end", () => process.exit(0));
    process.stdin.resume();
  `, sidecarScript, bridge.bridgeSocketPath], { stdio: ["pipe", "ignore", "ignore"] });
  t.after(() => { parent.kill("SIGKILL"); });
  await waitForBridge(bridge, true);
  const exited = once(parent, "exit");
  parent.stdin!.end();
  assert.deepEqual(await exited, [0, null]);
  await waitForBridge(bridge, false, 6_000);

  const socket = connect(bridge.bridgeSocketPath);
  t.after(() => socket.destroy());
  const replacement = new JsonRpcPeer(new LineTransport({ input: socket, output: socket }));
  replacement.onRequest("conversation.create", () => {
    throw internalError("ConversationService/CreateConversation failed (HTTP 503): private legacy response");
  });
  replacement.onRequest("conversation.send", () => { socket.destroy(); });
  await waitForBridge(bridge, true);
  await assert.rejects(bridge.callBridge("conversation.create", { prompt: "fixture" }), (error: unknown) =>
    isVortexError(error) && /未能完成请求/.test(error.message) &&
    !error.message.includes("private legacy response") && error.details?.status === 503);
  // The request reached the peer but lost its reply. Retrying could send it twice.
  await assert.rejects(bridge.callBridge("conversation.send", { conversationId: "fixture", text: "already sent" }),
    (error: unknown) => isVortexError(error) && error.code === "UNAVAILABLE" &&
      /连接已中断/.test(error.message) && error.details?.code !== "NOT_SENT");
});

test("Antigravity warns once when ask_question stalls and cleans up on completion or close", { timeout: 5_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hikoo-ag-watch-")), file = join(dir, "transcript.jsonl");
  t.after(() => rm(dir, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  let content = "", runState = "RUN_STATE_RUNNING";
  let afterWarningPoll: (() => void) | undefined;
  const host = { connected: true, supportsUserInput: true, registerMcp() {}, unregisterMcp() {}, untrackMcpProxy() {},
    async callBridge(method: string, params: { offset: number; turnInput: AntigravityTurnInput; turnPayload: string; turnInputSeen: boolean }) {
      if (method === "conversation.create") return { conversationId: "c1" };
      if (method === "conversation.send") return { submitted: true };
      if (method === "conversation.get") return { state: { runState } };
      if (method === "conversation.turnEvidence") return {};
      await writeFile(file, content);
      const range = await readTranscriptRange(file, params.offset, false,
        { input: params.turnInput, payload: params.turnPayload, inputSeen: params.turnInputSeen });
      afterWarningPoll?.();
      afterWarningPoll = undefined;
      return range;
    },
  } as never;
  const session = new AntigravityDesktopSession(host, null, undefined, undefined, 10, undefined, undefined, 30);
  t.after(() => session.close());
  const notices: Extract<HarnessTurnEvent, { type: "notice" }>[] = [];
  let onWarning!: () => void;
  const warning = new Promise<void>(resolve => { onWarning = resolve; });
  session.onEvent((e) => { if (e.type === "notice") { notices.push(e); onWarning(); } });
  const question = (id: string, status = "running") => ({ id, type: "TOOL_CALL", status, name: "default_api:ask_question",
    input: { question: id === "stuck" ? "Target env?" : id, options: ["Staging", "Prod"] } });
  content = jsonl([{ id: "u", type: "USER_INPUT", content: "hi" }, question("stuck"), question("pending", "pending"),
    question("fast"), { id: "done", type: "TOOL_OUTPUT", tool_call_id: "fast", output: "A" },
    question("failing"), { id: "failed", type: "TOOL_ERROR", tool_call_id: "failing", error: "cancelled" },
    { id: "other", type: "TOOL_CALL", name: "ask_question_history" }]);
  const turn = session.send("hi", { messageId: "m1" });
  await Promise.race([warning, turn]);
  assert.deepEqual([notices.length, notices[0]?.level], [1, "warn"]);
  assert.match(notices[0].text, /Target env\?[\s\S]*Staging[\s\S]*Prod[\s\S]*请前往 Antigravity 原生窗口确认。$/);
  await new Promise<void>(resolve => { afterWarningPoll = resolve; });
  await delay(40);
  assert.equal(notices.length, 1);
  content += jsonl([{ id: "p2", type: "PLANNER_RESPONSE", tool_calls: [{ id: "late", name: "ask_question", args: "broken{" }] },
    { id: "r1", type: "PLANNER_RESPONSE", status: "DONE", content: "done" }]);
  t.mock.timers.tick(1_000);
  runState = "RUN_STATE_IDLE"; await turn; await delay(50); assert.equal(notices.length, 1);
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

for (const action of ["new", "resume"]) {
  test(`Antigravity ignores a late ${action} response after the caller aborts`, { timeout: 5_000 }, async t => {
    const original = deferred<{ conversationId: string; submitted: boolean }>();
    const posted = deferred<void>(), polling = deferred<void>();
    const calls: string[] = [];
    const host = { connected: true, registerManagedSession() {}, releaseManagedSessionWhenIdle() {},
      async callBridge(method: string, params: { text?: string; statOnly?: boolean }) {
        if (method === "conversation.create" || method === "conversation.send") {
          calls.push(method);
          if (calls.length === 1) {
            posted.resolve();
            return original.promise;
          }
          return { conversationId: "next", submitted: true };
        }
        if (method === "conversation.get") return { state: { runState: "RUN_STATE_RUNNING" } };
        if (method === "conversation.transcript" && !params.statOnly) polling.resolve();
        return { size: 0 };
      },
    } as unknown as AntigravityBridgeHost;
    const session = new AntigravityDesktopSession(host, action === "resume" ? "resumed" : null, undefined,
      undefined, 1, undefined, undefined, undefined, undefined, undefined, "read-only");
    t.after(() => session.close());
    const bound: string[] = [];
    session.onNativeSession(id => bound.push(id));
    const abortFirst = new AbortController(), abortNext = new AbortController();
    const first = assert.rejects(session.send("first", { signal: abortFirst.signal }), { name: "AbortError" });
    await posted.promise;
    abortFirst.abort();
    await first;
    const next = assert.rejects(session.send("next", { signal: abortNext.signal }), { name: "AbortError" });
    await polling.promise;
    if (action === "new") original.resolve({ conversationId: "late", submitted: true });
    else original.reject(new Error("old bridge reply"));
    abortNext.abort();
    await next;
    assert.equal(session.nativeSessionId, action === "new" ? "next" : "resumed");
    assert.deepEqual(bound, action === "new" ? ["next"] : []);
    assert.deepEqual(calls, action === "new"
      ? ["conversation.create", "conversation.create", "conversation.send"]
      : ["conversation.send", "conversation.send"]);
  });
}

test("Antigravity preserves NOT_SENT before submission and on explicit refusal", { timeout: 5_000 }, async t => {
  const cursor = deferred<{ size: number }>(), reading = deferred<void>();
  const submit = t.mock.fn(() => ({ submitted: false }));
  let hold = true;
  const host = { connected: true, unregisterMcp() {},
    async callBridge(method: string) {
      if (method === "conversation.send") return submit();
      if (method === "conversation.transcript" && hold) {
        hold = false;
        reading.resolve();
        return cursor.promise;
      }
      return { size: 0 };
    },
  } as unknown as AntigravityBridgeHost;
  const session = new AntigravityDesktopSession(host, "resumed", undefined, undefined, 60_000);
  t.after(() => session.close());
  const notSent = { code: "UNAVAILABLE", details: { code: "NOT_SENT" } };
  const controller = new AbortController();
  const first = assert.rejects(session.send("first", { signal: controller.signal }), { name: "AbortError" });
  await reading.promise;
  controller.abort();
  await first;
  assert.equal(submit.mock.callCount(), 0);
  cursor.resolve({ size: 0 });
  await assert.rejects(session.send("next"), notSent);
  assert.equal(submit.mock.callCount(), 1);
});

test("Antigravity drops a steer whose turn ended while its transcript cursor was pending", { timeout: 5_000 }, async t => {
  const cursor = deferred<{ size: number }>(), steering = deferred<void>();
  const firstPoll = deferred<void>(), nextPoll = deferred<void>();
  let statCalls = 0;
  const submitted: string[] = [];
  const host = { connected: true, unregisterMcp() {},
    async callBridge(method: string, params: { text: string; statOnly?: boolean }) {
      if (method === "conversation.get") return { state: { runState: "RUN_STATE_RUNNING" } };
      if (method === "conversation.send") {
        submitted.push(params.text);
        return { submitted: true };
      }
      if (method === "conversation.transcript") {
        if (params.statOnly && ++statCalls === 2) {
          steering.resolve();
          return cursor.promise;
        }
        if (!params.statOnly) (submitted.length === 1 ? firstPoll : nextPoll).resolve();
      }
      return { size: 0 };
    },
  } as unknown as AntigravityBridgeHost;
  const session = new AntigravityDesktopSession(host, "resumed", undefined, undefined, 1);
  t.after(() => session.close());
  const abortFirst = new AbortController(), abortNext = new AbortController();
  const first = assert.rejects(session.send("first", { signal: abortFirst.signal }), { name: "AbortError" });
  await firstPoll.promise;
  const stale = session.steer("old steer");
  await steering.promise;
  abortFirst.abort();
  await first;
  const next = assert.rejects(session.send("next", { signal: abortNext.signal }), { name: "AbortError" });
  await nextPoll.promise;
  cursor.resolve({ size: 0 });
  assert.deepEqual(await stale, { accepted: false, outcome: "not-sent", reason: "STEER_TURN_ENDED" });
  assert.deepEqual(submitted, ["first", "next"]);
  abortNext.abort();
  await next;
});

test("a native steer can take over a live send before its final reply", { timeout: 5_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "hikoo-ag-steer-handoff-")), file = join(dir, "transcript.jsonl");
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(file, "");
  const rows: unknown[] = [];
  let reading!: () => void, steered!: () => void;
  const firstRead = new Promise<void>(resolve => { reading = resolve; });
  const steerWritten = new Promise<void>(resolve => { steered = resolve; });
  const turnUsage = { source: "antigravity_native_transcript_planner_steps", responseIds: ["step-2"], inputTokens: 14, outputTokens: 3 };
  const host = { connected: true, unregisterMcp() {},
    async callBridge(method: string, params: { text: string; offset?: number; statOnly?: boolean;
      turnInput?: AntigravityTurnInput; turnPayload: string; turnInputSeen: boolean; turnSteerPayloads?: string[]; allowIncomplete?: boolean }) {
      if (method === "conversation.get") return { state: { runState: "RUN_STATE_RUNNING" } };
      if (method === "conversation.nativeTranscriptCursor") return undefined;
      if (method === "conversation.turnEvidence") {
        assert.equal(params.allowIncomplete, true);
        return { turnUsage };
      }
      if (method === "conversation.send") {
        rows.push({ type: "SYSTEM_MESSAGE", content: `<SYSTEM_MESSAGE>\n[Message] source=test content=${params.text}\n</SYSTEM_MESSAGE>` });
        await writeFile(file, jsonl(rows));
        if (rows.length === 2) steered();
        return { submitted: true };
      }
      assert.equal(method, "conversation.transcript");
      if (params.turnInput && !params.turnSteerPayloads?.length) {
        reading();
        await steerWritten;
      }
      return readTranscriptRange(file, params.offset, params.statOnly, params.turnInput ? {
        input: params.turnInput, payload: params.turnPayload, inputSeen: params.turnInputSeen, steerPayloads: params.turnSteerPayloads,
      } : undefined);
    },
  } as unknown as AntigravityBridgeHost;
  const session = new AntigravityDesktopSession(host, "fixture", undefined, undefined, 5);
  t.after(() => session.close());
  const events: HarnessTurnEvent[] = [];
  session.onEvent(event => events.push(event));
  const sending = session.send("first");
  await firstRead;
  const [original, steering] = await Promise.all([sending, session.steer("second")]);
  assert.deepEqual([original.accepted, original.complete, steering.accepted], [true, true, true]);
  assert.deepEqual([original.turnUsage, original.observedModel, original.toolObservable], [turnUsage, undefined, undefined]);
  assert.deepEqual(events.filter(event => event.type === "turn-completed" || event.type === "turn-failed"),
    [{ type: "turn-completed", result: original }]);
});

function steerFixture(t: TestContext, confirmationMs?: number, model?: string) {
  const state = { connected: true, idle: false, text: "", beforeRead: () => {} };
  const submit = t.mock.fn(() => ({ submitted: true }));
  const read = t.mock.fn(() => {
    state.beforeRead();
    const content = state.text ? jsonl([{ type: "USER_INPUT", content: state.text }]) : "";
    return { content, size: Buffer.byteLength(content), start: 0 };
  });
  const host = { get connected() { return state.connected; }, unregisterMcp() {},
    async callBridge(method: string, params: { statOnly?: boolean }) {
      if (method === "conversation.get") return { state: { runState: state.idle ? "RUN_STATE_IDLE" : "RUN_STATE_RUNNING" } };
      if (method === "conversation.send") return submit();
      return params.statOnly ? { size: 0 } : read();
    },
  } as unknown as AntigravityBridgeHost;
  const session = new AntigravityDesktopSession(host, "fixture", model ? { model } : undefined, undefined, 2,
    undefined, undefined, undefined, confirmationMs);
  const notices: HarnessTurnEvent[] = [];
  session.onEvent(event => { if (event.type === "notice") notices.push(event); });
  t.after(() => session.close());
  return { state, session, submit, read, notices };
}

test("steer checks the desktop before submitting when the last state was running", async t => {
  const { state, session, submit } = steerFixture(t);
  assert.equal((await session.status()).state, "running");
  state.idle = true;
  assert.deepEqual(await session.steer("continue"),
    { accepted: false, outcome: "not-sent", reason: "STEER_TURN_ENDED" });
  assert.equal(submit.mock.callCount(), 0);
});

test("concurrent steers share an idle observation and all report that the turn ended", async t => {
  const dataDir = await mkdtemp(join(tmpdir(), "hikoo-ag-steer-flight-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const callBridge = t.mock.fn(async (method: string) => {
    assert.equal(method, "conversation.get");
    await pending;
    return { state: { runState: "RUN_STATE_IDLE" } };
  });
  const host = { connected: true, unregisterMcp() {}, callBridge } as unknown as AntigravityBridgeHost;
  const session = new AntigravityDesktopSession(host, "fixture", undefined, undefined, 5, undefined, dataDir);
  t.after(() => session.close());
  const requests = Array.from({ length: 4 }, () => session.steer("continue"));
  release();
  const results = await Promise.all(requests);
  const ended = { accepted: false, outcome: "not-sent", reason: "STEER_TURN_ENDED" };
  assert.deepEqual([callBridge.mock.callCount(), results], [1, [ended, ended, ended, ended]]);
});

test("steer reports a 429 against the active model family and keeps the delivery error", async t => {
  const model = "claude-opus-5-5-high";
  const { session, submit } = steerFixture(t, undefined, model);
  const updates: HarnessQuotaUpdate[] = [];
  session.onQuota(quota => updates.push(quota));
  submit.mock.mockImplementation(() => { throw unavailable("Limited", { status: 429 }); });
  await assert.rejects(session.steer("continue"), { code: "UNAVAILABLE", details: { deliveryUncertain: true } });
  assert.deepEqual(updates.map(quota => [quota.state, quota.bucket, quota.servedModel]), [["exhausted", "claude", model]]);
});

test("steer confirms a delayed input on the final read after the idle grace period", async t => {
  const { state, session, submit, read } = steerFixture(t);
  let now = Date.now(), reads = 0;
  t.mock.method(Date, "now", () => now);
  state.beforeRead = () => {
    if (++reads === 1) { now += 6_000; state.idle = true; }
    else if (reads === 2) now += 4_000;
    else state.text = "continue";
  };
  assert.deepEqual(await session.steer("continue"), { accepted: true, mode: "native" });
  assert.deepEqual([submit.mock.callCount(), read.mock.callCount()], [1, 3]);
});

test("steer confirms a late transcript after the calling RPC ends", async t => {
  const { state, session, submit, notices } = steerFixture(t, 0), rpc = new AbortController();
  assert.deepEqual(await session.steer("continue", { messageId: "late", signal: rpc.signal }),
    { accepted: false, outcome: "unverified", reason: "STEER_UNVERIFIED" });
  rpc.abort();
  state.text = "continue";
  await delay(35);
  assert.deepEqual(notices, [{ type: "notice", level: "info", code: "STEER_ACCEPTED", messageId: "late", text: "continue" }]);
  assert.equal(submit.mock.callCount(), 1);
});

test("steer rereads the baseline after a shrink and finds a UTF-8 input within the overlapping range", async t => {
  const dir = await mkdtemp(join(tmpdir(), "hikoo-ag-steer-offset-")), file = join(dir, "transcript.jsonl");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const payload = "继续 🧪 处理最近一轮的日志";
  const prefix = jsonl([{ type: "USER_INPUT", content: payload }]);
  const initial = prefix + jsonl([{ type: "PLANNER_THOUGHT", content: "中".repeat(5_200) }]);
  const shorter = prefix + jsonl([{ type: "PLANNER_THOUGHT", content: "中".repeat(4_300) }]);
  const resized = shorter + jsonl([{ type: "PLANNER_RESPONSE", content: "old" }]);
  await writeFile(file, prefix);
  const reads: number[] = [];
  const host = { connected: true, unregisterMcp() {},
    async callBridge(method: string, { statOnly, offset = 0 }: { statOnly?: boolean; offset?: number }) {
      if (method === "conversation.get") return { state: { runState: "RUN_STATE_RUNNING" } };
      if (method === "conversation.send") {
        await writeFile(file, initial);
        return { submitted: true };
      }
      assert.equal(method, "conversation.transcript");
      if (statOnly) return readTranscriptRange(file, offset, true);
      reads.push(offset);
      if (reads.length === 2) await writeFile(file, resized);
      if (reads.length === 4) await writeFile(file, shorter + jsonl([{ type: "USER_INPUT", content: payload }]));
      return readTranscriptRange(file, offset);
    },
  } as unknown as AntigravityBridgeHost;
  const session = new AntigravityDesktopSession(host, "fixture", undefined, undefined, 5, undefined, dir, undefined, 0);
  t.after(() => session.close());
  const notices: HarnessTurnEvent[] = [];
  session.onEvent(event => { if (event.type === "notice") notices.push(event); });
  assert.deepEqual(await session.steer(payload, { messageId: "late" }),
    { accepted: false, outcome: "unverified", reason: "STEER_UNVERIFIED" });
  const deadline = Date.now() + 1_000;
  while (!notices.length && Date.now() < deadline) await delay(10);
  assert.deepEqual(notices, [{ type: "notice", level: "info", code: "STEER_ACCEPTED", messageId: "late", text: payload }]);
  const beforeOffset = Buffer.byteLength(prefix);
  assert.deepEqual(reads, [beforeOffset, Buffer.byteLength(initial) - 4_096, beforeOffset, Buffer.byteLength(resized) - 4_096]);
});

test("closing the session stops late steering probes", async t => {
  const { state, session, submit, read, notices } = steerFixture(t, 0);
  assert.equal((await session.steer("continue", { messageId: "late" })).accepted, false);
  const reads = read.mock.callCount();
  await session.close();
  state.text = "continue";
  await delay(25);
  assert.deepEqual([read.mock.callCount(), submit.mock.callCount(), notices.length], [reads, 1, 0]);
});

test("steer fails immediately on either side of the submission boundary", async t => {
  const { state, session, submit, read } = steerFixture(t);
  state.connected = false;
  await assert.rejects(session.steer("continue"), { code: "UNAVAILABLE", details: { code: "NOT_SENT" } });
  assert.equal(submit.mock.callCount(), 0);
  state.connected = true;
  state.beforeRead = () => { state.connected = false; };
  await assert.rejects(session.steer("continue"), { code: "UNAVAILABLE", details: { deliveryUncertain: true } });
  assert.deepEqual([submit.mock.callCount(), read.mock.callCount()], [1, 1]);
});

test("Antigravity tracks non-daemon background tasks until completion or restart", async t => {
  const dir = await mkdtemp(join(tmpdir(), "hikoo-ag-background-")), nativeId = "native";
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = transcriptFile(nativeId, dir, true);
  await mkdir(dirname(file), { recursive: true });
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  let failRunState = false;
  const host = { connected: true, unregisterMcp() {},
    async callBridge() {
      if (failRunState) throw unavailable("Fixture state query failed.");
      return { state: { runState: "RUN_STATE_IDLE" } };
    },
  } as unknown as AntigravityBridgeHost;
  const session = new AntigravityDesktopSession(host, nativeId, undefined, undefined, 10, undefined, dir);
  t.after(() => session.close());
  const state = async () => (await session.status()).state;
  assert.equal(await state(), "idle");

  const started = (callId: string, taskId: string) => ({ type: "GENERIC", tool_call_id: callId, status: "RUNNING",
    content: "Tool is running as a background task with task id: " + taskId + "." });
  await writeFile(file, jsonl([
    { type: "PLANNER_RESPONSE", tool_calls: [{ id: "daemon", name: "run_command", args: '{"IsDaemon": true,' },
      { id: "work", name: "run_command", args: { IsDaemon: false } }] },
    { type: "GENERIC", tool_call_id: "daemon", status: "RUNNING", content: "Starting the server" },
    started("daemon", "task-daemon"), started("work", "task-10"),
  ]));
  assert.deepEqual(await session.status(), { state: "running", nativeSessionId: nativeId, reason: "后台任务执行中" });
  await appendFile(file, jsonl([{ type: "SYSTEM_MESSAGE",
    content: '<SYSTEM_MESSAGE>\n[Message] sender=system priority=MESSAGE_PRIORITY_HIGH content=Why does the log say Task id "task-10" finished?\n</SYSTEM_MESSAGE>' }]));
  assert.equal(await state(), "running");
  const saved = file + ".saved";
  await rename(file, saved);
  await mkdir(file);
  assert.equal(await state(), "running");
  await rm(file, { recursive: true });
  await rename(saved, file);
  t.mock.timers.tick(5_000);
  failRunState = true;
  assert.equal(await state(), "running");
  failRunState = false;

  await appendFile(file, jsonl([{ type: "SYSTEM_MESSAGE",
    content: `<SYSTEM_MESSAGE>\n[Message] sender=${nativeId}/task-10 priority=MESSAGE_PRIORITY_HIGH content=Task finished\n</SYSTEM_MESSAGE>` }]));
  assert.equal(await state(), "idle");

  await appendFile(file, jsonl([started("next", nativeId + "/task-202")]));
  assert.equal(await state(), "running");
  await appendFile(file, jsonl([restartNotice]));
  assert.equal(await state(), "idle");
});

test("Antigravity idle async-reply syncs background callbacks deterministically without duplicating send() or polling when idle", { timeout: 10_000 }, async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "hikoo-ag-async-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const convId = "conv-async-sync";
  const file = transcriptFile(convId, dataDir, true);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, "");

  let runState = "RUN_STATE_IDLE";
  let getCalls = 0;
  const host = {
    connected: true,
    registerMcp() {},
    unregisterMcp() {},
    untrackMcpProxy() {},
    async callBridge(method: string, params: { text?: string; offset?: number; statOnly?: boolean;
      turnInput?: AntigravityTurnInput; turnPayload?: string; turnInputSeen?: boolean; turnSteerPayloads?: string[] }) {
      if (method === "conversation.get") {
        getCalls += 1;
        return { state: { runState } };
      }
      if (method === "conversation.nativeTranscriptCursor") return undefined;
      if (method === "conversation.turnEvidence") return {};
      if (method === "conversation.send") {
        await appendFile(file, jsonl([
          { type: "SYSTEM_MESSAGE", content: `<SYSTEM_MESSAGE>\n[Message] sender=system priority=MESSAGE_PRIORITY_HIGH content=${params.text}\n</SYSTEM_MESSAGE>` },
          { type: "PLANNER_RESPONSE", status: "RUNNING", model: "gemini-3",
            tool_calls: [{ id: "background", name: "run_command" }, { id: "inspect", name: "read_file" }] },
          { type: "GENERIC", tool_call_id: "background", status: "RUNNING",
            content: "Tool is running as a background task with task id: task-101." },
        ]));
        return { submitted: true };
      }
      if (method === "conversation.transcript") {
        return readTranscriptRange(file, params.offset, params.statOnly, params.turnInput && params.turnPayload !== undefined ? {
          input: params.turnInput, payload: params.turnPayload, inputSeen: params.turnInputSeen === true, steerPayloads: params.turnSteerPayloads,
        } : undefined);
      }
      return {};
    },
  } as unknown as AntigravityBridgeHost;

  const liveFsEvents = new Set<number>();
  const fsHook = createHook({
    init(id, type) { if (type === "FSEVENTWRAP") liveFsEvents.add(id); },
    destroy(id) { liveFsEvents.delete(id); },
  }).enable();
  t.after(() => fsHook.disable());
  assert.equal(liveFsEvents.size, 0);
  const session = new AntigravityDesktopSession(host, convId, undefined, undefined, 15, undefined, dataDir);
  t.after(() => session.close());
  const asyncReplies: Extract<HarnessTurnEvent, { type: "async-reply" }>[] = [];
  const handoff = new Promise<void>(resolve => {
    session.onEvent(event => {
      if (event.type === "async-reply") asyncReplies.push(event);
      if (event.type === "tool-update" && event.callId === "background" && event.status === "completed") resolve();
    });
  });

  // An outstanding ordinary tool keeps the turn open. Its result allows the background handoff to finish the turn.
  let settled = false;
  const turn = session.send("Run background task", { messageId: "m1" }).finally(() => { settled = true; });
  await Promise.race([handoff, turn]);
  await delay(45);
  assert.equal(settled, false);
  await appendFile(file, jsonl([{ type: "GENERIC", tool_call_id: "inspect", status: "DONE", content: "Inspected." }]));
  const turn1 = await turn;
  assert.deepEqual([turn1.accepted, turn1.complete, turn1.text], [true, true, undefined]);
  assert.equal((await session.status()).state, "running");
  await delay(60);
  assert.equal(asyncReplies.length, 0);

  // 2. Idle session with no transcript writes performs zero background runState polls (P-1a).
  const pollsBeforeIdleWait = getCalls;
  await delay(80);
  assert.equal(getCalls, pollsBeforeIdleWait);

  // 3. Background callback + tool call + partial streaming must NOT emit prematurely.
  const task1Offset = (await stat(file)).size;
  runState = "RUN_STATE_RUNNING";
  await appendFile(file, jsonl([
    { type: "SYSTEM_MESSAGE", content: `The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-08T15:31:25Z sender=${convId}/task-101 priority=MESSAGE_PRIORITY_HIGH content=Task 101 finished\n</SYSTEM_MESSAGE>` },
    { type: "PLANNER_RESPONSE", status: "DONE", model: "gemini-3", content: "Checking output...", tool_calls: [{ id: "tc-1", name: "read_file" }] },
    { type: "GENERIC", tool_call_id: "tc-1", status: "DONE", content: "ok" },
    { type: "PLANNER_RESPONSE", status: "RUNNING", model: "gemini-3", content: "Partial stream..." },
  ]));
  await delay(70);
  assert.equal(asyncReplies.length, 0);

  // 4. Final DONE reply written while runState is still RUNNING waits until RUN_STATE_IDLE without needing another file write.
  await appendFile(file, jsonl([
    { type: "PLANNER_RESPONSE", status: "DONE", model: "gemini-3", input_tokens: 500, cache_read_tokens: 1500, output_tokens: 40, content: "Background task 101 conclusion." },
  ]));
  await delay(50);
  assert.equal(asyncReplies.length, 0);
  runState = "RUN_STATE_IDLE";
  const waitUntil = async (pred: () => boolean, timeoutMs = 1_500) => {
    const deadline = Date.now() + timeoutMs;
    while (!pred() && Date.now() < deadline) await delay(15);
    assert.ok(pred(), "Timed out waiting for async-reply");
  };
  await waitUntil(() => asyncReplies.length === 1);
  assert.equal(asyncReplies[0].type, "async-reply");
  assert.equal(asyncReplies[0].replyId, `ag-async:${convId}:${task1Offset}`);
  assert.equal(asyncReplies[0].text, "Background task 101 conclusion.");
  assert.equal(asyncReplies[0].servedModel, "gemini-3");
  assert.deepEqual(
    [
      asyncReplies[0].metrics?.model,
      asyncReplies[0].metrics?.contextUsedTokens,
      asyncReplies[0].metrics?.contextWindowTokens,
      asyncReplies[0].metrics?.contextPercent,
    ],
    ["gemini-3", 2000, 1_000_000, 0],
  );

  // 5. Multiple sequential callbacks + external desktop turn sealed in one burst emit both callbacks in order and ignore desktop USER_INPUT & restartNotice.
  const batchBase = (await stat(file)).size;
  const cbA = jsonl([
    { type: "SYSTEM_MESSAGE", content: `<SYSTEM_MESSAGE>\n[Message] source=background_callback content=Subagent A finished\n</SYSTEM_MESSAGE>` },
    { type: "PLANNER_RESPONSE", status: "DONE", model: "gemini-3", content: "Subagent A conclusion." },
  ]);
  const cbBOffset = batchBase + Buffer.byteLength(cbA);
  const cbB = jsonl([
    { type: "SYSTEM_MESSAGE", content: `<SYSTEM_MESSAGE>\n[Message] sender=${convId}/task-202 priority=MESSAGE_PRIORITY_HIGH content=Task 202 finished\n</SYSTEM_MESSAGE>` },
    { type: "PLANNER_RESPONSE", status: "DONE", model: "gemini-3", content: "Task 202 conclusion." },
  ]);
  const externalTurn = jsonl([
    { type: "USER_INPUT", content: "Manual desktop message" },
    restartNotice,
    { type: "PLANNER_RESPONSE", status: "DONE", model: "gemini-3", content: "Manual desktop reply" },
  ]);
  runState = "RUN_STATE_RUNNING";
  await appendFile(file, cbA + cbB + externalTurn);
  await waitUntil(() => asyncReplies.length === 3);
  assert.deepEqual(
    asyncReplies.slice(1).map(({ replyId, text }) => [replyId, text]),
    [
      [`ag-async:${convId}:${batchBase}`, "Subagent A conclusion."],
      [`ag-async:${convId}:${cbBOffset}`, "Task 202 conclusion."],
    ],
  );
  runState = "RUN_STATE_IDLE";
  await delay(60);
  assert.equal(asyncReplies.length, 3);

  // 6. close() releases fs.watch and timers completely with zero lingering handles or late events.
  assert.equal(liveFsEvents.size, 1);
  await session.close();
  await delay(20);
  assert.equal(liveFsEvents.size, 0);
  const pollsAfterClose = getCalls;
  await appendFile(file, jsonl([
    { type: "SYSTEM_MESSAGE", content: `<SYSTEM_MESSAGE>\n[Message] sender=${convId}/task-999 priority=MESSAGE_PRIORITY_HIGH content=Late task\n</SYSTEM_MESSAGE>` },
    { type: "PLANNER_RESPONSE", status: "DONE", content: "Late reply after close" },
  ]));
  await delay(80);
  assert.equal(asyncReplies.length, 3);
  assert.equal(getCalls, pollsAfterClose);
});

async function waitForAsyncReply(pred: () => boolean) {
  const deadline = Date.now() + 1_500;
  while (!pred() && Date.now() < deadline) await delay(15);
  assert.ok(pred(), "Timed out waiting for async-reply");
}

const turnPayload = "Run background task";
const doneReply = (content: string) => ({ type: "PLANNER_RESPONSE", status: "DONE", content });
const backgroundCallback = (content: string) => ({ type: "SYSTEM_MESSAGE", source: "background_callback", content });

async function activeCallbackFixture(t: TestContext, output: string | ((text: string) => string), resumed = false, mcpProxy?: StdioMcpProxy) {
  const dataDir = await mkdtemp(join(tmpdir(), "hikoo-ag-active-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const conversationId = "active-callback";
  const file = transcriptFile(conversationId, dataDir, true);
  await mkdir(dirname(file), { recursive: true });
  const history = resumed ? jsonl([{ type: "USER_INPUT", content: "先前任务" }]) : "";
  await writeFile(file, history);
  const desktop = { runState: "RUN_STATE_IDLE", beforePoll: async () => {}, beforeRead: (_offset?: number) => {} };
  const host = {
    connected: true,
    supportsUserInput: true,
    unregisterMcp() {},
    untrackMcpProxy() {},
    async callBridge(method: string, params: { asUser?: boolean; text?: string; offset?: number; statOnly?: boolean;
      turnInput?: AntigravityTurnInput; turnPayload?: string; turnInputSeen?: boolean; turnSteerPayloads?: string[] }) {
      if (method === "conversation.get") {
        await desktop.beforePoll();
        return { state: { runState: desktop.runState } };
      }
      if (method === "conversation.create") return { conversationId };
      if (method === "conversation.send") {
        const input = params.asUser ? { type: "USER_INPUT", content: params.text } : { type: "SYSTEM_MESSAGE",
          content: `<SYSTEM_MESSAGE>\n[Message] sender=system priority=MESSAGE_PRIORITY_HIGH content=${params.text}\n</SYSTEM_MESSAGE>` };
        await appendFile(file, jsonl([input]) + (typeof output === "string" ? output : output(params.text ?? "")));
        return { submitted: true };
      }
      if (method === "conversation.nativeTranscriptCursor" || method === "conversation.turnEvidence") return {};
      assert.equal(method, "conversation.transcript");
      const scope = params.turnInput && params.turnPayload !== undefined ? {
        input: params.turnInput, payload: params.turnPayload, inputSeen: params.turnInputSeen === true, steerPayloads: params.turnSteerPayloads,
      } : undefined;
      if (scope) desktop.beforeRead(params.offset);
      return { ...await readTranscriptRange(file, params.offset, params.statOnly, scope), full: true };
    },
  } as unknown as AntigravityBridgeHost;
  const session = new AntigravityDesktopSession(host, resumed ? conversationId : null, undefined, mcpProxy, 5, undefined, dataDir);
  t.after(() => session.close());
  const events: HarnessTurnEvent[] = [];
  session.onEvent((event) => events.push(event));
  const asyncReplies = () => events.filter(event => event.type === "async-reply").map(({ replyId, text }) => [replyId, text]);
  return { session, desktop, file, beforeOffset: Buffer.byteLength(history), conversationId, events, asyncReplies };
}

test("Antigravity attributes merged callbacks to the distinct turns that started their tasks", { timeout: 5000 }, async t => {
  const fixture = await activeCallbackFixture(t, text => {
    const ids = text === "Start earlier tasks" ? ["earlier-one", "earlier-two", "delayed"]
      : text === "Start later task" ? ["later-one"] : [];
    return ids.length ? jsonl([
      { type: "PLANNER_RESPONSE", status: "RUNNING", tool_calls: ids.map(id => ({ id, name: "run_command" })) },
      ...ids.map(id => ({ type: "GENERIC", tool_call_id: id, status: "RUNNING",
        content: `Tool is running as a background task with task id: ${id}.` })),
    ]) : jsonl([doneReply("Human reply")]);
  }, true);
  const { session, file, conversationId, events } = fixture;
  await session.send("Start earlier tasks", { messageId: "earlier-turn" });
  await session.send("Start later task", { messageId: "later-turn" });
  const replies = () => events.filter(event => event.type === "async-reply");
  await appendFile(file, jsonl([
    { ...backgroundCallback("Task finished"), sender: `${conversationId}/earlier-one` },
    backgroundCallback('Task id "earlier-two" finished'),
    backgroundCallback('Task id "later-one" finished'),
    doneReply("Merged result"),
    backgroundCallback("No task ID in this callback"),
    doneReply("Adjacent result"),
  ]));
  await waitForAsyncReply(() => replies().length >= 2);

  await session.send("Human question", { messageId: "human-turn" });
  await appendFile(file, jsonl([
    backgroundCallback('Task id "delayed" finished'), doneReply("Delayed result"),
    backgroundCallback("No task ID after the human turn"), doneReply("Unknown origin"),
  ]));
  await waitForAsyncReply(() => replies().length >= 4);
  assert.deepEqual(replies().map(({ text, originMessageIds }) => [text, originMessageIds]), [
    ["Merged result", ["earlier-turn", "later-turn"]],
    ["Adjacent result", ["later-turn"]],
    ["Delayed result", ["earlier-turn"]],
    ["Unknown origin", undefined],
  ]);
});

test("Antigravity retains confirmed steer origins across a later human task", { timeout: 5000 }, async t => {
  const task = (id: string) => [
    { type: "PLANNER_RESPONSE", status: "RUNNING", tool_calls: [{ id, name: "run_command" }] },
    { type: "GENERIC", tool_call_id: id, status: "RUNNING", content: `Tool is running as a background task with task id: ${id}.` },
  ];
  const { session, desktop, file, events } = await activeCallbackFixture(t, text => {
    if (text === "Later human input") {
      desktop.runState = "RUN_STATE_IDLE";
      return jsonl(task("human-task"));
    }
    return "";
  }, true);
  const started = deferred<void>();
  desktop.runState = "RUN_STATE_RUNNING";
  desktop.beforeRead = () => started.resolve();
  const original = session.send("First human input", { messageId: "first" });
  await started.promise;
  assert.deepEqual(await session.steer("Internal input", { messageId: "dispatch" }), { accepted: true, mode: "native" });
  assert.equal((await original).complete, true);
  await appendFile(file, jsonl([...task("internal-one"), ...task("internal-two")]));
  await session.send("Later human input", { messageId: "human" });
  await appendFile(file, jsonl([
    backgroundCallback('Task id "internal-one" finished'), doneReply("Internal result"),
    backgroundCallback('Task id "human-task" finished'), backgroundCallback('Task id "internal-two" finished'), doneReply("Mixed result"),
    backgroundCallback('Task id "human-task" completed'), doneReply("Human result"),
  ]));
  const replies = () => events.filter(event => event.type === "async-reply");
  await waitForAsyncReply(() => replies().length >= 3);
  assert.deepEqual(replies().map(({ text, originMessageIds }) => [text, originMessageIds]), [
    ["Internal result", ["dispatch"]],
    ["Mixed result", ["human", "dispatch"]],
    ["Human result", ["human"]],
  ]);
});

test("Antigravity waits for ask_user after a completed text reply and an idle status", { timeout: 5_000 }, async t => {
  let waiting = true, now = Date.now(), polls = 0;
  const proxy = { serverName: "hikoo-relay", get hasPendingQuestion() { return waiting; }, async close() {} } as StdioMcpProxy;
  const output = jsonl([doneReply("I need your input"), { type: "TOOL_CALL", id: "question", name: "ask_user", status: "RUNNING" }]);
  const { session, desktop, file, events } = await activeCallbackFixture(t, output, true, proxy);
  t.mock.method(Date, "now", () => now);
  desktop.beforeRead = () => { now += 20_000; };
  desktop.beforePoll = async () => {
    if (++polls === 1) return;
    waiting = false;
    await appendFile(file, jsonl([{ type: "TOOL_OUTPUT", tool_call_id: "question", output: "A" }, doneReply("User chose A")]));
  };
  const result = await session.send(turnPayload);
  assert.equal(result.text, "User chose A");
  assert.deepEqual(events.flatMap(event => event.type === "turn-completed" ? [event.result.text] : []), ["User chose A"]);
});

test("Antigravity shares runState for one second and discards reads overtaken by a send", async t => {
  const { session, desktop } = await activeCallbackFixture(t, jsonl([doneReply("done")]), true);
  let now = Date.now(), polls = 0, release!: () => void;
  t.mock.method(Date, "now", () => now);
  let held: Promise<void> | undefined = new Promise(resolve => { release = resolve; });
  desktop.beforePoll = async () => { polls++; await held; };

  const first = session.status(), second = session.status();
  assert.equal(polls, 1);
  release();
  assert.deepEqual((await Promise.all([first, second])).map(({ state }) => state), ["idle", "idle"]);
  now += 999;
  assert.equal((await session.status()).state, "idle");
  assert.equal(polls, 1);

  now += 1;
  held = new Promise(resolve => { release = resolve; });
  const oldRead = session.status();
  assert.equal(polls, 2);
  held = undefined;
  assert.equal((await session.send(turnPayload)).text, "done");
  assert.equal(polls, 3);
  desktop.runState = "RUN_STATE_RUNNING";
  assert.equal((await session.status()).state, "running");
  assert.equal(polls, 4);
  desktop.runState = "RUN_STATE_IDLE";
  release();
  assert.equal((await oldRead).state, "idle");
  assert.equal((await session.status()).state, "running");
  assert.equal(polls, 4);
});

test("Antigravity status times out per caller and treats a service disconnect as unknown", async t => {
  const dataDir = await mkdtemp(join(tmpdir(), "hikoo-ag-status-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const running = { state: { runState: "RUN_STATE_RUNNING" } };
  let get = async () => ({ state: { runState: "RUN_STATE_IDLE" } });
  const callBridge = t.mock.fn((method: string) => {
    assert.equal(method, "conversation.get");
    return get();
  });
  const host = { connected: true, unregisterMcp() {}, callBridge } as unknown as AntigravityBridgeHost;
  const warm = new AntigravityDesktopSession(host, "warm", undefined, undefined, 15, undefined, dataDir);
  const cold = new AntigravityDesktopSession(host, "cold", undefined, undefined, 15, undefined, dataDir);
  t.after(() => Promise.all([warm.close(), cold.close()]));
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  assert.equal((await warm.status()).state, "idle");
  t.mock.timers.tick(1_000);

  let finish!: (result: typeof running) => void;
  const stalled = new Promise<typeof running>(resolve => { finish = resolve; });
  get = () => stalled;
  const warmStatus = warm.status(), coldStatus = cold.status();
  t.mock.timers.tick(750);
  const follower = warm.status();
  t.mock.timers.tick(750);
  assert.deepEqual(await warmStatus, { state: "idle", nativeSessionId: "warm" });
  assert.deepEqual(await coldStatus, { state: "unknown", nativeSessionId: "cold", reason: desktopTimeout });
  assert.equal(callBridge.mock.callCount(), 3);
  finish(running);
  assert.equal((await follower).state, "running");

  t.mock.timers.tick(1_000);
  get = async () => { throw unavailable(desktopDisconnected); };
  assert.deepEqual(await warm.status(), { state: "unknown", nativeSessionId: "warm", reason: desktopDisconnected });
});

test("Antigravity remembers a transcript-confirmed idle turn until the desktop disconnects", async t => {
  const { session, desktop, conversationId } = await activeCallbackFixture(t, jsonl([doneReply("done")]), true);
  const timeOut = async () => { throw new Error(desktopTimeout); };
  desktop.runState = "RUN_STATE_RUNNING";
  assert.equal((await session.status()).state, "running");
  desktop.beforePoll = timeOut;
  assert.equal((await session.send(turnPayload)).text, "done");

  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  let disconnect!: (error: Error) => void;
  const pending = new Promise<void>((_, reject) => { disconnect = reject; });
  desktop.beforePoll = () => pending;
  const stalled = session.status();
  t.mock.timers.tick(1_500);
  assert.equal((await stalled).state, "idle");

  const gone = session.status();
  disconnect(unavailable(desktopDisconnected));
  const disconnected = await gone;
  assert.deepEqual([disconnected.state, disconnected.reason, disconnected.nativeSessionId],
    ["unknown", desktopDisconnected, conversationId]);
  desktop.beforePoll = timeOut;
  const retried = await session.status();
  assert.deepEqual([retried.state, retried.reason], ["unknown", desktopTimeout]);
});

async function checkDelayedTurnCompletion(t: TestContext, concurrentSteer: boolean) {
  const dataDir = await mkdtemp(join(tmpdir(), "hikoo-ag-delayed-turn-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const conversationId = "delayed-turn", file = transcriptFile(conversationId, dataDir, true);
  await mkdir(dirname(file), { recursive: true });
  const toolOutput = "file contains 42 rows", finalText = `The ${toolOutput}.`;
  let elapsed = 0, fullReads = 0, incrementalReads = 0;
  let release!: () => void, steer: ReturnType<AntigravityDesktopSession["steer"]> | undefined;
  const held = new Promise<void>(resolve => { release = resolve; });
  let captured = false, sends = 0, doneWritten = false;
  const completions: [number, boolean, boolean, string | undefined][] = [];
  t.mock.method(Date, "now", () => elapsed);
  const host = { connected: true, supportsUserInput: true, unregisterMcp() {},
    async callBridge(method: string, params: { asUser?: boolean; text?: string; offset?: number; turnInput?: AntigravityTurnInput;
      turnPayload: string; turnInputSeen: boolean }) {
      if (method === "conversation.create") return { conversationId };
      if (method === "conversation.send" && params.asUser) {
        await writeFile(file, jsonl([{ type: "USER_INPUT", content: params.text }]));
        return { submitted: true };
      }
      if (method === "conversation.get") {
        if (elapsed === 0) elapsed = 250;
        const runState = elapsed >= 360 && elapsed < 680 ? "RUN_STATE_RUNNING" : "RUN_STATE_IDLE";
        if (elapsed === 300) { captured = true; await held; }
        return { state: { runState } };
      }
      if (method === "conversation.send") { sends++; return { submitted: false }; }
      if (method === "conversation.turnEvidence") return {};
      assert.equal(method, "conversation.transcript");
      const offset = params.offset ?? 0;
      if (offset > 0 && ++incrementalReads === 2) {
        elapsed = 680;
        await appendFile(file, jsonl([
          { type: "GENERIC", tool_call_id: "read", status: "DONE", content: toolOutput },
          doneReply(finalText),
        ]));
        doneWritten = true;
        elapsed = 750;
      } else if (incrementalReads > 2 && offset > 0) elapsed += 250;
      const range = await readTranscriptRange(file, offset, false, {
        input: params.turnInput!, payload: params.turnPayload, inputSeen: params.turnInputSeen,
      });
      if (offset === 0 && ++fullReads === 2) {
        if (concurrentSteer) {
          elapsed = 300;
          steer = session.steer("extra");
        }
        elapsed = 360;
        await appendFile(file, jsonl([{ type: "PLANNER_RESPONSE", status: "RUNNING", content: "partial",
          tool_calls: [{ id: "read", name: "read_file" }] }]));
        elapsed = 500;
      }
      return { ...range, full: true };
    },
  } as unknown as AntigravityBridgeHost;
  const session = new AntigravityDesktopSession(host, null, undefined, undefined, 5, undefined, dataDir);
  t.after(() => session.close());
  const events: HarnessTurnEvent[] = [];
  session.onEvent(event => {
    events.push(event);
    if (concurrentSteer && event.type === "text-delta" && event.delta === "partial") {
      setImmediate(() => { elapsed = 575; release(); });
    }
    if (event.type === "turn-completed") {
      completions.push([elapsed, doneWritten, event.result.complete, event.result.text]);
    }
  });

  const result = await session.send(turnPayload);
  const returnedAfterDone = doneWritten;
  await steer;
  assert.deepEqual([captured, sends], [concurrentSteer, 0]);
  assert.deepEqual(completions.map(([ms, ...rest]) => [ms >= 680, ...rest]),
    [[true, true, true, finalText]], JSON.stringify(completions));
  assert.deepEqual([returnedAfterDone, result.complete, result.text], [true, true, finalText]);
  assert.ok(events.some(event => event.type === "tool-update" && event.callId === "read" &&
    event.status === "completed" && event.output === toolOutput));
}

test("Antigravity waits for the tool result when a turn starts after an idle poll", { timeout: 5_000 },
  t => checkDelayedTurnCompletion(t, false));

test("Antigravity waits for the final reply despite a steer whose earlier idle snapshot returns late", { timeout: 5_000 },
  t => checkDelayedTurnCompletion(t, true));

test("Antigravity splits a background callback written in the next active poll at its UTF-8 byte offset", { timeout: 5_000 }, async t => {
  const main = { ...doneReply("中文主回答 🧪"), model: "gemini-3", input_tokens: 10, cache_read_tokens: 5 };
  const followUp = { ...doneReply("L2217 后台补充"), model: "gemini-3", input_tokens: 100, cache_read_tokens: 25 };
  const callback = jsonl([backgroundCallback("L2216 Task finished"), followUp]);
  const { session, desktop, file, beforeOffset, conversationId, events, asyncReplies } =
    await activeCallbackFixture(t, jsonl([main]).replaceAll("\n", "\r\n"), true);
  let callbackOffset: number | undefined;
  let failedRecheck = false, pollsAfterCallback = 0;
  desktop.runState = "RUN_STATE_RUNNING";
  desktop.beforePoll = async () => {
    if (callbackOffset !== undefined) {
      // Leave the turn running through the first recheck and its retry.
      if (++pollsAfterCallback === 2) desktop.runState = "RUN_STATE_IDLE";
    } else if (events.some(event => event.type === "text-delta" && event.delta === main.content)) {
      callbackOffset = (await stat(file)).size;
      await appendFile(file, callback);
    }
  };
  desktop.beforeRead = offset => {
    if (!failedRecheck && callbackOffset !== undefined && offset === beforeOffset && desktop.runState === "RUN_STATE_RUNNING") {
      failedRecheck = true;
      throw new Error("Temporary transcript read failure");
    }
  };

  const result = await session.send(turnPayload);
  assert.ok(failedRecheck);
  assert.equal(result.text, main.content);
  assert.equal(result.metrics?.contextUsedTokens, 15);
  assert.deepEqual(events.filter(event => event.type === "text-delta").map(event => event.delta), [main.content]);
  assert.ok(events.every(event => event.type !== "metrics" || event.metrics.contextUsedTokens === 15));
  assert.equal(desktop.runState, "RUN_STATE_RUNNING");
  assert.ok(callbackOffset !== undefined);
  const range = await readTranscriptRange(file, beforeOffset, false, { input: "SYSTEM_MESSAGE", payload: turnPayload, inputSeen: false });
  assert.deepEqual([range.turnState, range.end, range.size], ["ended", callbackOffset, callbackOffset + Buffer.byteLength(callback)]);
  await waitForAsyncReply(() => asyncReplies().length >= 1);
  const expected = [[`ag-async:${conversationId}:${callbackOffset}`, followUp.content]];
  assert.deepEqual(asyncReplies(), expected);
  await delay(50);
  assert.deepEqual(asyncReplies(), expected);
});

test("Antigravity hands off consecutive callbacks from an active turn in transcript order", async t => {
  const main = doneReply("Main response"), replyA = doneReply("Task A response 🧪"), replyB = doneReply("Task B response");
  const a = jsonl([backgroundCallback("Task A finished"), replyA]);
  const b = jsonl([backgroundCallback("Task B finished"), replyB]);
  const { session, file, conversationId, asyncReplies } = await activeCallbackFixture(t, jsonl([main]) + a + b);
  assert.equal((await session.send(turnPayload)).text, main.content);
  const offset = (await stat(file)).size - Buffer.byteLength(a + b);
  await waitForAsyncReply(() => asyncReplies().length >= 2);
  assert.deepEqual(asyncReplies(), [
    [`ag-async:${conversationId}:${offset}`, replyA.content],
    [`ag-async:${conversationId}:${offset + Buffer.byteLength(a)}`, replyB.content],
  ]);
});

test("Antigravity keeps a callback during a tool chain within the active turn", async t => {
  const finalReply = doneReply("Tool chain finished");
  const { session, file, asyncReplies } = await activeCallbackFixture(t, jsonl([
    { ...doneReply("Checking output"), tool_calls: [{ id: "check", name: "read_file" }] },
    backgroundCallback("Other task finished"),
    { type: "GENERIC", tool_call_id: "check", status: "DONE", content: "ok" },
    finalReply,
  ]));
  assert.equal((await session.send(turnPayload)).text, finalReply.content);
  const range = await readTranscriptRange(file, 0, false, { input: "USER_INPUT", payload: turnPayload, inputSeen: false });
  assert.equal(range.turnState, "matched");
  await delay(50);
  assert.deepEqual(asyncReplies(), []);
});

test("Antigravity scans an already written callback when the active turn completes without another write", async t => {
  const main = doneReply("Main response"), followUp = doneReply("Background response");
  const callback = jsonl([backgroundCallback("Task finished"), followUp]);
  const { session, desktop, file, conversationId, asyncReplies } = await activeCallbackFixture(t, jsonl([main]) + callback, true);
  assert.equal((await session.send(turnPayload)).text, main.content);
  let idleChecks = 0;
  desktop.beforePoll = async () => {
    if (++idleChecks === 1) throw new Error("Temporary idle status timeout");
  };
  const offset = (await stat(file)).size - Buffer.byteLength(callback);
  await waitForAsyncReply(() => asyncReplies().length >= 1);
  assert.ok(idleChecks >= 2);
  const expected = [[`ag-async:${conversationId}:${offset}`, followUp.content]];
  assert.deepEqual(asyncReplies(), expected);
  await delay(50);
  assert.deepEqual(asyncReplies(), expected);
});

test("findAntigravityProjectId matches gitFolder.folderUri and prefers the most specific non-sidecar project", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "hikoo-ag-projects-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const configDir = join(root, "config"), projectsDir = join(configDir, "projects");
  const parentWorkspace = join(root, "sp"), gitWorkspace = join(parentWorkspace, "hikoo"), nestedDir = join(gitWorkspace, "packages");
  const unmatchedDir = join(root, "other");
  await Promise.all([projectsDir, nestedDir, unmatchedDir].map((dir) => mkdir(dir, { recursive: true })));

  await writeFile(join(projectsDir, "parent.json"), JSON.stringify({
    id: "proj-parent",
    projectResources: { resources: [{ folderUri: pathToFileURL(parentWorkspace).href }] },
  }));
  await writeFile(join(projectsDir, "git-child.json"), JSON.stringify({
    id: "proj-git-child",
    projectResources: {
      resources: [
        null,
        { gitFolder: { folderUri: pathToFileURL(gitWorkspace).href, defaultBranch: "main" } },
      ],
    },
  }));
  await writeFile(join(projectsDir, "sidecar-nested.json"), JSON.stringify({
    id: "proj-sidecar",
    sidecar: { sidecarId: "sidecar-nested" },
    projectResources: { resources: [{ gitFolder: { folderUri: pathToFileURL(nestedDir).href } }] },
  }));

  assert.equal(await findAntigravityProjectId(gitWorkspace, configDir), "proj-git-child");
  assert.equal(await findAntigravityProjectId(nestedDir, configDir), "proj-git-child");
  assert.equal(await findAntigravityProjectId(parentWorkspace, configDir), "proj-parent");
  assert.equal(await findAntigravityProjectId(unmatchedDir, configDir), undefined);
});
