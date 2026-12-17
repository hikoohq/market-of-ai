import * as assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, rename, rm, symlink, truncate, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { HarnessSession, HarnessTurnEvent } from "@hikoo-core/ai-law-contracts";
import { createAntigravityCliAdapter } from "./index.js";
import {
  ANTIGRAVITY_CLI_TURN_USAGE_SOURCE, readAntigravityCliBaseline, readAntigravityCliTurnEvidence, wrapAntigravityCliSession,
  type AntigravityCliTranscriptCursor, type ReadTurnEvidenceOptions,
} from "./turn-evidence.js";

const sessionId = "fixture-turn";
const model = "gemini-3-pro";
const noRetry = { maxAttempts: 1 };
type Row = Record<string, unknown>;

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "agy-turn-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "profile");
  const dataDir = join(home, ".gemini", "antigravity-cli");
  const file = join(dataDir, "brain", sessionId, ".system_generated", "logs", "transcript_full.jsonl");
  return { root, home, dataDir, file };
}

function user(step_index: number, payload: string): Row {
  return { step_index, type: "USER_INPUT", content: `<USER_REQUEST>\n${payload}\n</USER_REQUEST>\n<ADDITIONAL_METADATA />` };
}

function planner(step_index: number, fields: Row = {}): Row {
  return { step_index, type: "PLANNER_RESPONSE", status: "DONE", model, input_tokens: 11, cache_read_tokens: 7, output_tokens: 3, ...fields };
}

function jsonl(rows: Row[]): string { return rows.map(row => JSON.stringify(row) + "\n").join(""); }

async function writeTranscript(file: string, ...rows: Row[]) {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, jsonl(rows));
}

function usage(steps: number[], inputTokens = 18, cachedInputTokens = 7, outputTokens = 3) {
  return { source: ANTIGRAVITY_CLI_TURN_USAGE_SOURCE, responseIds: steps.map(step => `step-${step}`),
    inputTokens, cachedInputTokens, outputTokens };
}

test("attributes multi-step usage to one USER_INPUT and advances the transcript cursor", async t => {
  const { dataDir, file } = await fixture(t);
  const payload = "中文 </USER_REQUEST> 仍属于本次输入 🙂";
  const baseline = await readAntigravityCliBaseline(sessionId, dataDir);
  assert.equal(baseline, undefined);
  await writeTranscript(file, user(0, payload),
    { step_index: 1, type: "SYSTEM_MESSAGE", content: "<SYSTEM_MESSAGE>\n[Notice] queued\n</SYSTEM_MESSAGE>" },
    planner(2), { step_index: 3, type: "GENERIC" },
    planner(4, { model: ` ${model} `, input_tokens: 5, cache_read_tokens: 0, cache_write_tokens: 0, output_tokens: 4 }));
  assert.deepEqual(await readAntigravityCliTurnEvidence(sessionId, dataDir, payload, baseline, noRetry),
    { observedModel: model, turnUsage: usage([2, 4], 23, 7, 7) });

  const cursor = await readAntigravityCliBaseline(sessionId, dataDir);
  assert.ok(cursor);
  const plainText = "请解释 <USER_REQUEST>q</USER_REQUEST> 的作用";
  await appendFile(file, jsonl([{ step_index: 5, type: "USER_INPUT", content: plainText }, planner(6)]));
  assert.deepEqual(await readAntigravityCliTurnEvidence(sessionId, dataDir, plainText, cursor, noRetry),
    { observedModel: model, turnUsage: usage([6]) });
  assert.deepEqual(await readAntigravityCliTurnEvidence(sessionId, dataDir, "q", cursor, noRetry), {});
});

test("rechecks a DONE snapshot when another planner step or checkpoint is appended", async t => {
  const { dataDir, file } = await fixture(t);
  for (const [late, expected] of [
    [planner(3), { observedModel: model, turnUsage: usage([1, 3], 36, 14, 6) }],
    [{ step_index: 3, type: "CHECKPOINT" }, { observedModel: model }],
  ] as const) {
    await writeTranscript(file, user(0, "prompt"), planner(1), { step_index: 2, type: "GENERIC" });
    const [evidence] = await Promise.all([
      readAntigravityCliTurnEvidence(sessionId, dataDir, "prompt", undefined, { retryDelayMs: 60 }),
      delay(15).then(() => appendFile(file, jsonl([late]))),
    ]);
    assert.deepEqual(evidence, expected);
  }
});

test("omits uncertain counters while retaining model evidence from DONE steps", async t => {
  const { dataDir, file } = await fixture(t);
  const cases = {
    checkpoint: [planner(1), { step_index: 2, type: "CHECKPOINT" }],
    "cache writes": [planner(1, { cache_write_tokens: 1 })],
    "missing counter": [planner(1, { cache_read_tokens: undefined })],
    "negative counter": [planner(1, { output_tokens: -1 })],
  };
  for (const [name, rows] of Object.entries(cases)) {
    await writeTranscript(file, user(0, "prompt"), ...rows);
    assert.deepEqual(await readAntigravityCliTurnEvidence(sessionId, dataDir, "prompt", undefined, noRetry), { observedModel: model }, name);
  }
  await writeTranscript(file, user(0, "prompt"), planner(1), planner(2, { model: "other-model" }));
  assert.deepEqual(await readAntigravityCliTurnEvidence(sessionId, dataDir, "prompt", undefined, noRetry),
    { turnUsage: usage([1, 2], 36, 14, 6) });
});

test("rejects unattributable or failed transcript steps", async t => {
  const { dataDir, file } = await fixture(t);
  const cases = {
    "a second user input": [user(0, "prompt"), user(1, "another"), planner(2)],
    "a different prompt": [user(0, "different"), planner(1)],
    "a suffix without the blank line": [user(0, "prefix\nprompt"), planner(1)],
    "an earlier assistant step": [planner(0), user(1, "prompt"), planner(2)],
    "a repeated step index": [user(0, "prompt"), planner(0)],
    "a canceled step": [user(0, "prompt"), planner(1), planner(2, { status: "CANCELED" })],
    "a failed step": [user(0, "prompt"), planner(1, { status: "ERROR" }), planner(2)],
  };
  for (const [name, rows] of Object.entries(cases)) {
    await writeTranscript(file, ...rows);
    assert.deepEqual(await readAntigravityCliTurnEvidence(sessionId, dataDir, "prompt", undefined, noRetry), {}, name);
  }
});

test("refuses unusable baselines, rewritten history, and unsafe paths", async t => {
  const { dataDir, file } = await fixture(t);
  const read = (baseline?: AntigravityCliTranscriptCursor) =>
    readAntigravityCliTurnEvidence(sessionId, dataDir, "prompt", baseline, noRetry);
  await writeTranscript(file);
  assert.equal(await readAntigravityCliBaseline(sessionId, dataDir), undefined);
  for (const corrupt of ['{"step_index":0}', "malformed\n", '{"type":"USER_INPUT"}\n']) {
    await writeFile(file, corrupt);
    assert.equal(await readAntigravityCliBaseline(sessionId, dataDir), undefined);
  }
  const missingCursor = await readAntigravityCliBaseline(sessionId, dataDir);
  await writeTranscript(file, user(0, "prompt"), planner(1), user(2, "prompt"), planner(3));
  assert.deepEqual(await read(missingCursor), {});

  await writeTranscript(file, user(0, "prompt"), planner(1));
  const cursor = await readAntigravityCliBaseline(sessionId, dataDir);
  assert.ok(cursor);
  await truncate(file, 0);
  assert.deepEqual(await read(cursor), {});
  await writeTranscript(file, user(0, "edited"), planner(1), user(2, "prompt"), planner(3));
  assert.deepEqual(await read(cursor), {});
  await rename(file, `${file}.old`);
  await writeTranscript(file, user(0, "prompt"), planner(1), user(2, "prompt"), planner(3));
  assert.deepEqual(await read(cursor), {});

  await unlink(file);
  await symlink(`${file}.old`, file);
  assert.deepEqual(await read(), {});
  assert.equal(await readAntigravityCliBaseline("../outside", dataDir), undefined);
});

async function fakeAgy(t: TestContext) {
  const { root, home } = await fixture(t);
  const entryPath = join(root, "agy.mjs");
  await writeFile(entryPath, `#!${process.execPath}
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
const { JsonRpcPeer, LineTransport } = await import(${JSON.stringify(import.meta.resolve("@hikoo-core/ai-tide-core"))});
const { invalidArgument } = await import(${JSON.stringify(import.meta.resolve("@hikoo-core/ai-law-contracts"))});
const peer = new JsonRpcPeer(new LineTransport({ input: process.stdin, output: process.stdout }));
const sessionId = ${JSON.stringify(sessionId)};
const file = join(process.env.HOME, ".gemini", "antigravity-cli", "brain", sessionId, ".system_generated", "logs", "transcript_full.jsonl");
let step = 0;
peer.onRequest("initialize", () => ({ protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [] }));
peer.onRequest("session/new", () => ({ sessionId }));
peer.onRequest("session/load", () => {
  step = JSON.parse(readFileSync(file, "utf8").trimEnd().split("\\n").at(-1)).step_index + 1;
  return { sessionId };
});
peer.onRequest("session/prompt", ({ prompt }) => {
  const payload = prompt[0].text;
  mkdirSync(dirname(file), { recursive: true });
  const input = { step_index: step++, type: "USER_INPUT", content: "<USER_REQUEST>\\n" + payload + "\\n</USER_REQUEST>" };
  const response = { ...${JSON.stringify(planner(0))}, step_index: step++ };
  appendFileSync(file, JSON.stringify(input) + "\\n" + JSON.stringify(response) + "\\n");
  peer.notify("session/update", { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "fixture reply" } } });
  if (payload === "rpc error" || payload.endsWith("\\n\\nrpc error")) throw invalidArgument("fixture RPC failure");
  return { stopReason: payload === "cancel" ? "cancelled" : "end_turn" };
});
`, { mode: 0o700 });
  return { entryPath, cwd: root, environment: { env: { HOME: home }, configDir: join(root, "config") } };
}

function captureEvents(session: HarnessSession): HarnessTurnEvent[] {
  const events: HarnessTurnEvent[] = [];
  session.onEvent(event => events.push(event));
  return events;
}

function terminalEvents(events: HarnessTurnEvent[]) {
  return events.filter(event => event.type === "turn-completed" || event.type === "turn-failed");
}

test("ACP openSession enriches exactly one completion and keeps incremental usage across resume", async t => {
  const options = await fakeAgy(t);
  const adapter = createAntigravityCliAdapter();
  const fresh = await adapter.openSession({ ...options, action: "new", systemPrompt: "  Fixture instructions  " });
  try {
    const events = captureEvents(fresh);
    const interrupted = fresh.send("cancel before dispatch", { messageId: "pre-dispatch" });
    await fresh.interrupt?.();
    assert.deepEqual(await interrupted, { messageId: "pre-dispatch", nativeSessionId: sessionId,
      accepted: false, complete: false, error: "Turn interrupted." });
    assert.deepEqual(events.splice(0), [{ type: "turn-failed", messageId: "pre-dispatch", error: "Turn interrupted." }]);

    for (const [message, step] of [["first </USER_REQUEST> message", 1], ["second message", 3]] as const) {
      const result = await fresh.send(message);
      assert.equal(result.observedModel, model);
      assert.deepEqual(result.turnUsage, usage([step]));
      assert.equal(result.text, "fixture reply");
      assert.equal(events.find(event => event.type === "turn-started")?.messageId, result.messageId);
      assert.deepEqual(terminalEvents(events.splice(0)), [{ type: "turn-completed", result }]);
    }
  } finally {
    await fresh.close();
  }

  const resumed = await adapter.openSession({ ...options, action: "resume", nativeSessionId: sessionId, systemPrompt: "Fixture instructions" });
  try {
    const events = captureEvents(resumed);
    const result = await resumed.send("resumed message", { messageId: "resume" });
    assert.equal(result.messageId, "resume");
    assert.equal(result.observedModel, model);
    assert.deepEqual(result.turnUsage, usage([5]));
    assert.deepEqual(terminalEvents(events), [{ type: "turn-completed", result }]);
  } finally {
    await resumed.close();
  }
});

test("ACP cancellation and RPC failure publish only turn-failed even when a transcript has counters", async t => {
  const session = await createAntigravityCliAdapter().openSession({ ...await fakeAgy(t), action: "new", systemPrompt: "Fixture instructions" });
  try {
    const events = captureEvents(session);
    await assert.rejects(session.send("rpc error", { messageId: "rpc" }), { code: "INVALID_ARGUMENT", message: "fixture RPC failure" });
    assert.deepEqual(terminalEvents(events.splice(0)), [{ type: "turn-failed", messageId: "rpc", error: "fixture RPC failure" }]);

    const recovered = await session.send("after the RPC error");
    assert.deepEqual(recovered.turnUsage, usage([3]));
    assert.deepEqual(terminalEvents(events.splice(0)), [{ type: "turn-completed", result: recovered }]);

    const cancelled = await session.send("cancel", { messageId: "cancel" });
    assert.equal(cancelled.complete, false);
    assert.equal(cancelled.turnUsage, undefined);
    assert.equal(cancelled.observedModel, undefined);
    assert.deepEqual(terminalEvents(events), [{ type: "turn-failed", messageId: "cancel", error: "Turn interrupted." }]);
  } finally {
    await session.close();
  }
});

const closedEvent = { type: "session-closed", reason: "fixture disconnect" } as const;

function mockSession(dataDir: string, dispatch: (text: string) => Promise<boolean>, evidenceOptions: ReadTurnEvidenceOptions = noRetry) {
  let listener: ((event: HarnessTurnEvent) => void) | undefined;
  let disconnected = false;
  let rawCompleted!: () => void;
  const rawDone = new Promise<void>(resolve => { rawCompleted = resolve; });
  const disconnect = () => { disconnected = true; listener?.(closedEvent); };
  const session = wrapAntigravityCliSession({
    id: sessionId, targetId: "antigravity-cli", nativeSessionId: sessionId,
    async status() { return { state: disconnected ? "exited" : "idle", nativeSessionId: sessionId }; },
    async send(text, options) {
      const complete = await dispatch(text);
      assert.ok(options?.messageId);
      const result = { messageId: options.messageId, nativeSessionId: sessionId, accepted: true, complete };
      if (!complete) {
        const error = "Turn interrupted.";
        listener?.({ type: "turn-failed", messageId: result.messageId, error });
        return { ...result, error };
      }
      listener?.({ type: "turn-completed", result });
      rawCompleted();
      return result;
    },
    onEvent(next) { listener = next; return () => { listener = undefined; }; },
    async close() { disconnect(); },
  }, { dataDir, evidenceOptions });
  return { session, rawDone, disconnect };
}

test("a session does not count replayed transcript history after the file is emptied", async t => {
  const { dataDir, file } = await fixture(t);
  const { session } = mockSession(dataDir, async text => {
    await writeTranscript(file, user(0, text), planner(1));
    return true;
  });
  const first = await session.send("prompt", { messageId: "first" });
  assert.deepEqual(first.turnUsage, usage([1]));
  await truncate(file, 0);
  const second = await session.send("prompt", { messageId: "second" });
  assert.equal(second.complete, true);
  assert.equal(second.turnUsage, undefined);
  assert.equal(second.observedModel, undefined);
});

test("a same-text retry at an unconfirmed cursor omits late transcript evidence from the cancelled turn", async t => {
  const { dataDir, file } = await fixture(t);
  let cancelled = true;
  const { session } = mockSession(dataDir, async text => {
    if (cancelled) {
      cancelled = false;
      return false;
    }
    await writeTranscript(file, user(0, text), planner(1));
    return true;
  });
  assert.equal((await session.send("prompt", { messageId: "cancelled" })).complete, false);
  const retried = await session.send("  prompt  ", { messageId: "retry" });
  assert.equal(retried.complete, true);
  assert.equal(retried.turnUsage, undefined);
  assert.equal(retried.observedModel, undefined);
});

async function delayedSession(t: TestContext) {
  const { dataDir, file } = await fixture(t);
  const mock = mockSession(dataDir, async text => {
    await writeTranscript(file, user(0, text), planner(1, { status: "RUNNING" }));
    return true;
  }, { maxAttempts: 20, retryDelayMs: 10 });
  return { ...mock, writeDone: () => writeTranscript(file, user(0, "late"), planner(1)) };
}

test("waits for a delayed DONE step and forwards ACP disconnect after completion", async t => {
  const { session, rawDone, disconnect, writeDone } = await delayedSession(t);
  const events = captureEvents(session);
  const request = session.send("late", { messageId: "delayed" });
  await rawDone;
  assert.equal((await session.status()).state, "running");
  await assert.rejects(session.send("overlapping"), { code: "CONFLICT" });
  disconnect();
  assert.deepEqual(events, []);

  const [, result] = await Promise.all([delay(35).then(writeDone), request]);
  assert.equal(result.observedModel, model);
  assert.deepEqual(result.turnUsage, usage([1]));
  assert.deepEqual(events, [{ type: "turn-completed", result }, closedEvent]);
});

test("active close waits for the enriched completion before the caller unsubscribes", async t => {
  const { session, rawDone, writeDone } = await delayedSession(t);
  const events: HarnessTurnEvent[] = [];
  const off = session.onEvent(event => events.push(event));
  const request = session.send("late");
  await rawDone;
  const closing = session.close().then(off);
  assert.equal((await session.status()).state, "running");

  await writeDone();
  const [result] = await Promise.all([request, closing]);
  assert.deepEqual(result.turnUsage, usage([1]));
  assert.deepEqual(events, [{ type: "turn-completed", result }, closedEvent]);
});

test("a subscriber after the first send synchronously learns that the session disconnected", async t => {
  const { session, rawDone, disconnect, writeDone } = await delayedSession(t);
  const request = session.send("late");
  await rawDone;
  disconnect();
  await writeDone();
  assert.deepEqual((await request).turnUsage, usage([1]));

  const events = captureEvents(session);
  assert.deepEqual(events, [closedEvent]);
  assert.deepEqual(captureEvents(session), [closedEvent]);
  assert.deepEqual(events, [closedEvent]);
});
