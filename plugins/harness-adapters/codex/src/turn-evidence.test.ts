import { strict as assert } from "node:assert";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CodexAdapter } from "./index.js";
import { appServer, temporary } from "./test/fixture.js";
import { codexTurnEvidence } from "./turn-evidence.js";

test("Codex proves one turn's token rollup and call pairs from its native thread", async t => {
  const home = await mkdtemp(join(tmpdir(), "codex-evidence-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, "sessions"));
  const path = join(home, "sessions", "rollout-thread.jsonl");
  const row = (type: string, payload: object) => ({ type, payload });
  const event = (type: string) => row("event_msg", { type, turn_id: "turn" });
  const usage = (response_id: string, input_tokens: number, cumulative: number) => row("token_usage_record", {
    turn_id: "turn", thread_id: "thread", response_id, usage: { input_tokens }, turn_token_usage: { input_tokens: cumulative },
  });
  const log = [
    row("session_meta", { id: "thread" }), event("task_started"), usage("one", 5, 5), usage("one", 5, 5),
    row("response_item", { type: "function_call", call_id: "call", name: "exec" }),
    row("response_item", { type: "function_call_output", call_id: "call" }),
    ...[["commentary", "I will verify the result."], ["final_answer", '{"report.md":"done"}']].map(([phase, text]) =>
      row("response_item", { type: "message", role: "assistant", phase, content: [{ type: "output_text", text }] })),
  ];
  const store = (total: number, last_agent_message = '{"report.md":"done"}') => writeFile(path,
    [...log, usage("two", 15, total), row("event_msg", { type: "task_complete", turn_id: "turn", last_agent_message })]
      .map(value => JSON.stringify(value)).join("\n") + "\n");
  await store(20);
  const metering = {
    turnUsage: { source: "codex_native_jsonl_dedup_response_id", responseIds: ["one", "two"], inputTokens: 20 },
    toolObservable: true, toolCalls: [{ callId: "call", name: "exec", status: "completed", sourceLine: 5, outputLine: 6 }],
  };
  assert.deepEqual(await codexTurnEvidence(home, path, "thread", "turn"), { ...metering, finalAnswer: '{"report.md":"done"}' });
  await store(20, "Not the final message.");
  assert.deepEqual(await codexTurnEvidence(home, path, "thread", "turn"), metering);
  await store(19);
  assert.deepEqual(await codexTurnEvidence(home, path, "thread", "turn"), {});
  const responseIds = Array.from({ length: 58 }, (_, i) => `response-${i}`);
  const aborted = (tail: object[]) => writeFile(path, [
    ...log.slice(0, 2), row("turn_context", { turn_id: "turn", effort: "high" }),
    ...responseIds.map((id, i) => usage(id, 2, 2 * (i + 1))), ...log.slice(4), ...tail,
  ].map(value => JSON.stringify(value)).join("\n") + "\n");
  for (const tail of [[event("turn_aborted")], [row("event_msg", { type: "task_started", turn_id: "next" })], []]) {
    await aborted(tail);
    assert.deepEqual(await codexTurnEvidence(home, path, "thread", "turn", undefined, { allowIncomplete: true }), {
      turnUsage: { source: "codex_native_jsonl_dedup_response_id", responseIds, inputTokens: 116 },
    });
  }
  await aborted([usage("conflict", 2, 117), event("turn_aborted")]);
  assert.deepEqual(await codexTurnEvidence(home, path, "thread", "turn", undefined, { allowIncomplete: true }), {});
});
import type { HarnessTurnEvent } from "@hikoo-core/ai-law-contracts";
import { handleTurnNotification, type PendingTurn } from "./turn-events.js";


test("Codex publishes usage for an interrupted reply and for an active turn stopped by close", async t => {
  const home = await temporary(t), sessionId = "fixture-thread";
  const path = join(home, "sessions", "rollout-fixture-thread.jsonl");
  await mkdir(join(home, "sessions"));
  const entryPath = await appServer(home, `
const path = ${JSON.stringify(path)}, threadId = ${JSON.stringify(sessionId)};
const append = rows => fs.appendFileSync(path, rows.map(row => JSON.stringify(row)).join("\\n") + "\\n");
read(request => {
  const { method, params } = request;
  if (method === "thread/start" || method === "thread/resume") return reply(request, { thread: { id: threadId, path } });
  if (method !== "turn/start") return;
  if (!fs.existsSync(path)) append([{ type: "session_meta", payload: { id: threadId } }]);
  const turn_id = params.input[0].text;
  const row = (type, payload) => ({ type, payload: { turn_id, ...payload } });
  const usage = { input_tokens: 25, output_tokens: 6 };
  append([row("event_msg", { type: "task_started" }), row("token_usage_record", {
    thread_id: threadId, response_id: "response-" + turn_id, usage, turn_token_usage: usage,
  })]);
  if (turn_id === "aborted") {
    append([row("event_msg", { type: "turn_aborted" })]);
    return reply(request, { turn: { id: turn_id, status: "interrupted" } });
  }
  reply(request, { turn: { id: turn_id, status: "inProgress" } });
  notify("item/agentMessage/delta", { threadId, turnId: turn_id, delta: "partial" });
});
`);
  const session = await new CodexAdapter().openSession({ cwd: home, environment: { homeDir: home }, entryPath, action: "new" });
  t.after(() => session.close());
  const events: HarnessTurnEvent[] = [];
  const streamed = new Promise<void>(resolve => session.onEvent(event => {
    events.push(event);
    if (event.type === "text-delta") resolve();
  }));
  const expected = (turn: string) => ({ source: "codex_native_jsonl_dedup_response_id", responseIds: ["response-" + turn],
    inputTokens: 25, outputTokens: 6 });
  const result = await session.send("aborted");
  assert.deepEqual([result.complete, result.observedModel, result.nativeReasoningEffort, result.toolObservable, result.turnUsage],
    [false, undefined, undefined, undefined, expected("aborted")]);
  const sending = assert.rejects(session.send("stopped"), /session is closed/);
  await streamed;
  await Promise.all([sending, session.close()]);
  assert.deepEqual(events.filter(event => event.type === "turn-failed").map(event => event.turnUsage),
    [expected("aborted"), expected("stopped")]);
  assert.equal(events.at(-1)?.type, "session-closed");
});

test("Codex separates agent messages without splitting chunks or repeating completed items", () => {
  const pending: PendingTurn = { messageId: "message", turnId: "turn", turnIdReady: Promise.resolve("turn"),
    text: "", stepStartedAt: 0, resolve() {}, reject() {}, resolveTurnId() {} };
  const output: string[] = [];
  const emit = (event: HarnessTurnEvent) => { if (event.type === "text-delta") output.push(event.delta); };
  const send = (method: string, params: Record<string, unknown>) =>
    handleTurnNotification(method, params, "thread", pending, emit, () => {}, async () => {});
  send("agentMessage/delta", { delta: "Fi" });
  send("item/agentMessage/delta", { itemId: "one", delta: "rst" });
  send("item/completed", { item: { type: "agentMessage", id: "one", text: "First" } });
  send("item/agentMessage/delta", { itemId: "two", delta: "Sec" });
  send("item/agentMessage/delta", { itemId: "two", delta: "ond" });
  send("item/completed", { item: { type: "agentMessage", id: "two", text: "Second" } });
  send("item/completed", { item: { type: "agentMessage", id: "three", text: "\n\nThird" } });
  assert.equal(pending.text, "First\n\nSecond\n\nThird");
  assert.equal(output.join(""), pending.text);
});
