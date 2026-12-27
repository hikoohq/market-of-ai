import * as assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFile, chmod, mkdir, readFile, symlink, truncate, unlink, utimes, writeFile } from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import type { HarnessHistoryResult, PluginContext } from "@hikoo-core/ai-law-contracts";
import { serveHarnessAdapter } from "@hikoo-core/ai-tide-core/adapter";
import { CodexAdapter } from "./index.js";
import { appServer, temporary } from "./test/fixture.js";
import { readCodexRollout } from "./history.js";
import { readCodexTurnModels } from "./turn-models.js";

test("an older Codex tool page keeps output recorded after its paging cursor", async t => {
  const home = await temporary(t), directory = join(home, "sessions");
  await mkdir(directory);
  const item = (payload: Record<string, unknown>) => JSON.stringify({ type: "response_item", payload });
  await writeFile(join(directory, "rollout-parallel-thread.jsonl"), [
    item({ type: "message", role: "user", content: [{ text: "Compare both files" }] }),
    item({ type: "function_call", name: "read_file", call_id: "first" }),
    item({ type: "function_call", name: "read_file", call_id: "second" }),
    item({ type: "function_call_output", call_id: "first", output: "First file" }),
    item({ type: "function_call_output", call_id: "second", output: "Second file" }),
    item({ type: "message", role: "assistant", content: [{ text: "Both files match" }] }),
  ].join("\n") + "\n");
  const reply = await readCodexRollout(home, "thread", { limit: 1 });
  const second = await readCodexRollout(home, "thread", { limit: 1, beforeId: reply.oldestId });
  const first = await readCodexRollout(home, "thread", { limit: 1, beforeId: second.oldestId });
  const question = await readCodexRollout(home, "thread", { limit: 1, beforeId: first.oldestId });
  assert.deepEqual(first.messages[0].parts.map(part => part.type === "tool" && [part.callId, part.status, part.output]),
    [["first", "completed", "First file"]]);
  assert.deepEqual(question.messages[0].parts, [{ type: "text", text: "Compare both files" }]);
});

test("Codex offline pages reuse the whole rollout model scan until the file changes", async t => {
  const root = await temporary(t), thread = "model-fixture", directory = join(root, "sessions");
  const path = join(directory, "rollout-fixture-" + thread + ".jsonl");
  await mkdir(directory);
  const header = { type: "session_meta", payload: { id: thread } };
  const turn = (id: string, model: string) => [
    { type: "turn_context", payload: { turn_id: id, model } },
    { type: "response_item", payload: { id, type: "message", role: "assistant", content: [{ text: id }] } },
  ];
  const jsonl = (rows: unknown[]) => rows.map(row => JSON.stringify(row)).join("\n") + "\n";
  await writeFile(path, jsonl([header, ...["a", "b", "c"].flatMap(id => turn(id, "model-" + id))]));
  let reads = 0;
  const fs = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
  const openStream = fs.createReadStream;
  const stream = t.mock.method(fs, "createReadStream", (...args: Parameters<typeof openStream>) => {
    if (args[0] === path) reads++;
    return openStream(...args);
  });
  syncBuiltinESMExports();
  t.after(() => { stream.mock.restore(); syncBuiltinESMExports(); });

  let beforeId: string | undefined;
  for (const id of ["c", "b", "a"]) {
    const page = await readCodexRollout(root, thread, { beforeId, limit: 1 });
    assert.equal(page.messages[0]?.parts.find(part => part.type === "text")?.text, id);
    beforeId = page.oldestId;
  }
  t.diagnostic(`whole rollout model scans for 3 pages: ${reads}`);
  assert.equal(reads, 1);
  const view = await readCodexTurnModels(root, path, thread);
  view.items.clear();
  assert.equal((await readCodexTurnModels(root, path, thread)).items.get("a"), "model-a");
  const touched = new Date(Date.now() + 10_000);
  await utimes(path, touched, touched);
  await readCodexTurnModels(root, path, thread);
  assert.equal(reads, 2);
  await appendFile(path, jsonl(turn("d", "model-d")));
  assert.equal((await readCodexTurnModels(root, path, thread)).items.get("d"), "model-d");
  assert.equal(reads, 3);
  await truncate(path, Buffer.byteLength(jsonl([header, ...turn("a", "model-a")])));
  assert.deepEqual([...(await readCodexTurnModels(root, path, thread)).items.keys()], ["a"]);
  assert.equal(reads, 4);
  await unlink(path);
  assert.equal((await readCodexTurnModels(root, path, thread)).items.size, 0);
  assert.equal(reads, 4);
  await writeFile(path, jsonl([header, ...turn("r", "replacement")]));
  assert.equal((await readCodexTurnModels(root, path, thread)).items.get("r"), "replacement");
  assert.equal(reads, 5);
});

test("Codex app-server archives a thread and saved history cursors survive the move", async (t) => {
  const root = await temporary(t), file = "rollout-fixture-example-thread.jsonl";
  const sessions = join(root, "sessions"), destination = join(root, "archived_sessions", file);
  const active = join(sessions, file), calls = join(root, "archive-calls.jsonl");
  await mkdir(sessions);
  const original = [
    { type: "session_meta", payload: { id: "example-thread", cwd: root } },
    ...["question", "answer"].map((text, index) => ({ type: "response_item", payload: {
      type: "message", role: index ? "assistant" : "user", content: [{ text }],
    } })),
  ].map(row => JSON.stringify(row)).join("\n") + "\n";
  await writeFile(active, original);
  const entryPath = await appServer(root, `
const path = require("node:path");
read(request => {
  if (request.id === undefined) return;
  fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify([request.method, request.params]) + "\\n");
  if (request.method !== "thread/archive" || request.params.threadId !== "example-thread") {
    return send({ id: request.id, error: { code: -32601, message: "Unexpected request" } });
  }
  const home = process.env.CODEX_HOME;
  const archived = path.join(home, "archived_sessions");
  fs.mkdirSync(archived, { recursive: true });
  fs.renameSync(path.join(home, "sessions", ${JSON.stringify(file)}), path.join(archived, ${JSON.stringify(file)}));
  reply(request);
});
`);
  const options = { entryPath, cwd: root, nativeSessionId: "example-thread", environment: { configDir: root } };
  const adapter = new CodexAdapter();
  const page = await adapter.readHistory({ ...options, limit: 1 });
  assert.equal(page.truncated, true);
  assert.deepEqual(await adapter.archiveSession(options), { archived: true });
  assert.equal(await readFile(destination, "utf8"), original);
  await assert.rejects(readFile(active), { code: "ENOENT" });
  assert.deepEqual(JSON.parse((await readFile(calls, "utf8")).trim()), ["thread/archive", { threadId: "example-thread" }]);
  assert.deepEqual(await adapter.readHistory({ ...options, limit: 1 }), page);
  const older = await adapter.readHistory({ ...options, limit: 1, beforeId: page.oldestId });
  assert.deepEqual(older.messages[0].parts, [{ type: "text", text: "question" }]);
  assert.equal(older.truncated, false);
  assert.deepEqual(await adapter.listNativeSessions(options), []);
});

test("Codex accepts steering during a photo send and reads the rollout during and after a failed turn", { timeout: 8_000 }, async (t) => {
  const root = await temporary(t), environment = { configDir: root }, directory = join(root, "sessions", "2026", "11", "28");
  const historyCalls = join(root, "history-calls"), release = join(root, "release"), entryPath = await appServer(root, `
read((request) => {
  if (request.method === "thread/start") return reply(request, { thread: { id: "test-id" } });
  if (request.method === "turn/steer" && request.params.input.length === 1 && request.params.input[0].text === "continue")
    return reply(request, { turnId: request.params.expectedTurnId });
  if (request.method === "thread/read") {
    fs.appendFileSync(${JSON.stringify(historyCalls)}, "read\\n");
    return send({ id: request.id, error: { code: -32603, message: "unavailable" } });
  }
  if (request.method !== "turn/start") return;
  const params = { threadId: "test-id", turnId: "turn" };
  reply(request, { turn: { id: params.turnId, status: "inProgress" } });
  notify("item/agentMessage/delta", { ...params, delta: JSON.stringify(request.params.input) });
  const timer = setInterval(() => {
    if (!fs.existsSync(${JSON.stringify(release)})) return;
    clearInterval(timer);
    notify("error", { ...params, willRetry: false, error: { message: "Provider refused the turn" } });
    notify("turn/completed", { ...params, turn: { id: params.turnId, status: "failed" } });
  }, 10);
});
`);
  const override = process.env.HIKOO_NATIVE_CODEX_DIR, since = Date.now(), workspacePath = join(root, "project", "repo");
  process.env.HIKOO_NATIVE_CODEX_DIR = directory;
  t.after(() => { if (override === undefined) delete process.env.HIKOO_NATIVE_CODEX_DIR; else process.env.HIKOO_NATIVE_CODEX_DIR = override; });
  const usage = (input_tokens: number, output_tokens: number, cached_tokens: number, reasoning_tokens: number) =>
    ({ input_tokens, output_tokens, input_tokens_details: { cached_tokens }, output_tokens_details: { reasoning_tokens } });
  const records = [
    { type: "session_meta", payload: { id: "test-id", context: "x".repeat(40 * 1024), cwd: workspacePath } },
    { type: "turn_context", payload: { turn_id: "historic", model: "gpt-5" } },
    ...[usage(60, 10, 12, 4), usage(60, 10, 12, 4), usage(80, 16, 14, 7), usage(6, 2, 0, 0)].map((total_token_usage, i) =>
      ({ timestamp: since + i - 1, payload: { type: "token_count", info: { total_token_usage, last_token_usage: usage(3, 2, 1, 1) } } })),
    { type: "response_item", payload: { type: "message", id: "user", role: "user", content: [{ text: "hello" }] } },
    { type: "event_msg", payload: { type: "model_reroute", turn_id: "historic", to_model: "rerouted-tool-model" } },
    { type: "response_item", payload: { type: "function_call", id: "tool", call_id: "call", name: "Read", arguments: "{}" } },
    { type: "response_item", payload: { type: "function_call_output", call_id: "call", output: "read" } },
  ];
  const path = join(directory, "rollout-fixture-test-id.jsonl"), data = records.map(row => JSON.stringify(row)).join("\n") + "\n";
  await mkdir(directory, { recursive: true }).then(() => writeFile(path, data));
  const adapter = new CodexAdapter(), { parserVersion, scannedFiles: [file] } = await adapter.readUsage({ since });
  assert.deepEqual(file.records.map(row => [row.inputTokens, row.outputTokens, row.cacheReadTokens, row.reasoningTokens, row.model, row.workspacePath]),
    [[20, 6, 2, 3, "gpt-5", workspacePath], [3, 2, 1, 1, "gpt-5", workspacePath]]);
  const known = { mtimeMs: file.mtimeMs, size: file.size };
  const warm = await adapter.readUsage({ since, knownFiles: { [path]: { ...known, parserVersion } } });
  assert.deepEqual([warm.presentFiles, warm.scannedFiles], [[path], []]);
  assert.deepEqual((await adapter.readUsage({ since, knownFiles: { [path]: known } })).scannedFiles, [file]);
  assert.deepEqual(createHash("sha256").update(await readFile(path)).digest(), createHash("sha256").update(data).digest());
  const outside = join(directory, "rollout-fixture-outside.jsonl"), newer = new Date(2_100_000_000_000);
  await writeFile(outside, JSON.stringify({ type: "session_meta", payload: { id: "outside", cwd: join(root, "project-other") } }));
  await utimes(outside, newer, newer);
  const session = await adapter.openSession({ entryPath, cwd: root, action: "new", environment });
  t.after(() => session.close());
  const locked = join(root, "sessions", "0000-locked");
  await mkdir(locked, { mode: 0o000 });
  try {
    assert.equal(await session.fileSize?.(), Buffer.byteLength(data));
  } finally { await chmod(locked, 0o700); }
  const page = await session.history!({ limit: 1 }), options = { entryPath, environment, nativeSessionId: "test-id", limit: 1 };
  assert.deepEqual([page.oldestId, page.messages[0].observedModel], ["tool", "rerouted-tool-model"]);
  assert.deepEqual(page.messages[0].parts[0],
    { type: "tool", name: "Read", callId: "call", status: "completed", input: "{}", output: "read" });
  assert.equal((await adapter.readHistory({ ...options, beforeId: page.oldestId })).oldestId, "user");
  assert.equal((await adapter.listNativeSessions({ entryPath, environment, cwd: join(root, "project"), limit: 1 }))[0]?.nativeSessionId, "test-id");
  const precedingReads = await readFile(historyCalls, "utf8");
  const [photo, alias, missing, oversized] = ["photo.png", "alias.png", "missing.png", "oversized.png"].map(name => join(root, name));
  await Promise.all([writeFile(photo, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64")), writeFile(oversized, Buffer.alloc(4 * 1024 * 1024 + 1))]);
  await symlink(photo, alias);
  const send = session.send("hello", { attachments: [alias, missing, oversized, photo].map(path => ({ path, mimeType: "image/png" })) });
  try {
    assert.deepEqual(await session.steer!("continue"), { accepted: true, mode: "native", turnId: "turn" });
    assert.deepEqual([(await session.history!({ limit: 1 })).oldestId, await readFile(historyCalls, "utf8")], ["tool", precedingReads]);
  } finally {
    await writeFile(release, "");
    const result = await send;
    assert.deepEqual([result.error, JSON.parse(result.text ?? "")], ["Provider refused the turn", [{ type: "text", text: "hello" }, { type: "localImage", path: photo }]]);
  }
  await appendFile(path, "\n");
  assert.equal(await session.fileSize?.(), Buffer.byteLength(data) + 1);
});

test("Codex resumes paging on disk after an online cursor is lost", async (t) => {
  const root = await temporary(t), directory = join(root, "sessions"), total = 12;
  await mkdir(directory);
  const lines = Array.from({ length: total }, (_, index) => JSON.stringify({ type: "response_item",
    payload: { type: "message", role: "assistant", content: [{ text: `${index} ` + "字".repeat(256 * 1024) }] } }));
  await writeFile(join(directory, "rollout-fixture-long.jsonl"), lines.join("\n") + "\n");
  const adapter = new CodexAdapter(), options = { entryPath: root, environment: { configDir: root }, nativeSessionId: "long", limit: 2 };
  let page = await adapter.readHistory({ ...options, beforeId: "online-item" }), ids: string[] = [];
  assert.ok(page.messages.at(-1)?.parts.some((part) => part.type === "notice" && part.text.includes("离线")));
  for (;;) {
    ids.unshift(...page.messages.map(({ id }) => id));
    if (!page.truncated) break;
    assert.ok(page.oldestId && ids.length <= total);
    page = await adapter.readHistory({ ...options, beforeId: page.oldestId });
  }
  assert.deepEqual([new Set(ids).size, ids[0]], [total, "rollout-0"]);
});

test("Codex thread/resume passes excludeTurns, falls back on older CLI, and tolerates >8 MiB lines", { timeout: 15_000 }, async (t) => {
  const root = await temporary(t);
  const callsFile = join(root, "resume-calls.json");
  const entryPath = await appServer(root, `
const calls = [];
read((msg) => {
  if (msg.method === "thread/read") return reply(msg, { thread: { id: msg.params.threadId, turns: [] } });
  if (msg.method === "thread/resume") {
    calls.push(msg.params.excludeTurns);
    fs.writeFileSync(${JSON.stringify(callsFile)}, JSON.stringify(calls));
    if (msg.params.excludeTurns === true) {
      return send({ id: msg.id, error: { code: -32602, message: "unknown field \`excludeTurns\`, expected one of \`threadId\`" } });
    }
    return reply(msg, { thread: { id: msg.params.threadId, turns: [{ id: "big", blob: "x".repeat(10 * 1024 * 1024) }] } });
  }
  if (msg.method === "turn/start") {
    const target = { threadId: msg.params.threadId, turnId: "t1" };
    reply(msg, { turn: { id: "t1", status: "inProgress" } });
    notify("item/agentMessage/delta", { ...target, delta: "ok" });
    notify("turn/completed", { ...target, turn: { id: "t1", status: "completed" } });
  }
});
`);
  const session = await new CodexAdapter().openSession({
    entryPath, cwd: root, action: "resume", nativeSessionId: "huge-thread",
    environment: { configDir: join(root, "config") },
  });
  t.after(() => session.close());
  const result = await session.send("ping");
  assert.equal(result.complete, true);
  assert.equal(result.text, "ok");
  assert.deepEqual(JSON.parse(await readFile(callsFile, "utf8")), [true, null]);
});

function historyRpc(root: string, id: string) {
  const worker = serveHarnessAdapter(new CodexAdapter(), {} as PluginContext);
  return {
    dispose: worker.dispose,
    read: async (limit: number, beforeId?: string) => await worker.methods!["adapter.history.read"]({
      environment: { configDir: root }, nativeSessionId: id, limit, beforeId,
    }) as HarnessHistoryResult,
  };
}

test("W5-32 Codex pairs large out-of-order results and truncates UTF-8 only at the RPC boundary", async t => {
  const root = await temporary(t), dir = join(root, "sessions");
  await mkdir(dir);
  const items = [
    { type: "message", role: "user", content: [{ text: "start" }] },
    { type: "function_call", call_id: "a" }, { type: "custom_tool_call", call_id: "b" },
    { type: "message", role: "assistant", content: [{ text: "newer" }] },
    { type: "custom_tool_call_output", call_id: "b", output: "第二".repeat(200_000) },
    { type: "function_call_output", call_id: "a", output: "第一".repeat(200_000) },
  ];
  await writeFile(join(dir, "rollout-test-big.jsonl"), items.map(payload =>
    JSON.stringify({ type: "response_item", payload })).join("\r\n"));
  const last = await readCodexRollout(root, "big", { limit: 1 });
  const raw = await readCodexRollout(root, "big", { limit: 2, beforeId: last.oldestId });
  for (const { parts: [tool] } of raw.messages) {
    assert.ok(tool.type === "tool");
    assert.equal(Buffer.byteLength(tool.output!), 1_200_000);
  }
  const rpc = historyRpc(root, "big");
  t.after(() => rpc.dispose?.());
  const older = await rpc.read(2, last.oldestId);
  const first = await readCodexRollout(root, "big", { limit: 1, beforeId: older.oldestId });
  assert.equal(new Set([...first.messages, ...older.messages, ...last.messages].map(m => m.id)).size, 4);
  assert.deepEqual(first.messages[0].parts, [{ type: "text", text: "start" }]);
  for (const [index, message] of older.messages.entries()) {
    const tool = message.parts[0];
    assert.ok(tool.type === "tool");
    assert.deepEqual([tool.callId, tool.status], [index ? "b" : "a", "completed"]);
    assert.match(tool.output!, index ? /^第二.*\n\[已截断 / : /^第一.*\n\[已截断 /);
    assert.ok(!tool.output!.includes("�") && Buffer.byteLength(tool.output!) <= 16 * 1024);
  }
});

test("W5-32 Codex distinguishes a capped search from real EOF with an unfinished call", async t => {
  const root = await temporary(t), dir = join(root, "sessions");
  await mkdir(dir);
  const row = (payload: unknown) => JSON.stringify({ type: "response_item", payload }) + "\n";
  const call = row({ type: "function_call", call_id: "waiting" });
  const beforeId = "rollout-" + Buffer.byteLength(call);
  for (const capped of [false, true]) {
    const output = capped ? row({ type: "function_call_output", call_id: "waiting", output: "x".repeat(8 * 1024 * 1024) }) : "";
    await writeFile(join(dir, "rollout-test-" + capped + ".jsonl"), call + row({ type: "function_call", call_id: "other" }) + output);
    const part = (await readCodexRollout(root, String(capped), { beforeId, limit: 1 })).messages[0].parts[0];
    assert.ok(part.type === "tool");
    assert.equal(part.status, "running");
    if (capped) assert.match(part.output!, /读取已截断，结果未知/);
    else assert.equal(part.output, undefined);
  }
});

for (const limit of [2, 1]) {
  test("W5-32 fills the skipped result window before a Codex cursor, limit=" + limit, async t => {
    const root = await temporary(t), dir = join(root, "sessions");
    await mkdir(dir);
    const row = (payload: unknown) => JSON.stringify({ type: "response_item", payload }) + "\n";
    const call = row({ type: "function_call", call_id: "a" });
    const custom = row({ type: "custom_tool_call", call_id: "b" });
    const first = row({ type: "function_call_output", call_id: "a", output: "a".repeat(1280 * 1024) });
    const result = row({ type: "custom_tool_call_output", call_id: "b", output: "b".repeat(7 * 1024 * 1024) });
    const reply = row({ type: "message", role: "assistant", content: [{ text: "newer" }] });
    await writeFile(join(dir, "rollout-test-window.jsonl"), call + custom + first + result + reply);
    const rpc = historyRpc(root, "window");
    t.after(() => rpc.dispose?.());
    const last = await rpc.read(1);
    assert.deepEqual(last.messages[0].parts, [{ type: "text", text: "newer" }]);
    const older = await rpc.read(limit, last.oldestId);
    const tools = limit === 1 ? [...(await rpc.read(1, older.oldestId)).messages, ...older.messages] : older.messages;
    assert.deepEqual(tools.map(m => m.id), ["rollout-0", "rollout-" + Buffer.byteLength(call)]);
    for (const [index, { parts: [tool] }] of tools.entries()) {
      assert.ok(tool.type === "tool");
      assert.deepEqual([tool.callId, tool.status], [index ? "b" : "a", "completed"]);
      assert.match(tool.output!, index ? /^b+\n\[已截断 / : /^a+\n\[已截断 /);
      assert.ok(Buffer.byteLength(tool.output!) <= 16 * 1024);
    }
    assert.equal((await rpc.read(limit, tools[0].id)).messages.length, 0);
  });
}

test("W5-32 a single oversized output before the cursor reports unknown instead of a silent running call", async t => {
  const root = await temporary(t), dir = join(root, "sessions");
  await mkdir(dir);
  await writeFile(join(dir, "rollout-test-oversize.jsonl"), [
    { type: "function_call", call_id: "a" },
    { type: "function_call_output", call_id: "a", output: "x".repeat(8448 * 1024) },
    { type: "message", role: "assistant", content: [{ text: "newer" }] },
  ].map(payload => JSON.stringify({ type: "response_item", payload })).join("\n"));
  const rpc = historyRpc(root, "oversize");
  t.after(() => rpc.dispose?.());
  const last = await rpc.read(1);
  const older = await rpc.read(1, last.oldestId);
  const tool = older.messages[0].parts[0];
  assert.ok(tool.type === "tool");
  assert.equal(tool.output, "读取已截断，结果未知");
});
