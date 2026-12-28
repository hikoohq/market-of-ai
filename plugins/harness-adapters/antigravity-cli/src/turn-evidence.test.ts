import * as assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, rename, rm, symlink, truncate, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { HarnessQuotaUpdate, HarnessSession, HarnessTurnEvent } from "@hikoo-core/ai-law-contracts";
import { JsonRpcPeer, LineTransport } from "@hikoo-core/ai-tide-core";
import { AcpStdioSession } from "@hikoo-core/ai-tide-core/adapter";
import { createAntigravityCliAdapter } from "./index.js";
import { readUsage } from "./usage.js";
import {
  ANTIGRAVITY_CLI_TURN_USAGE_SOURCE, readAntigravityCliBaseline, readAntigravityCliTurnEvidence, wrapAntigravityCliSession,
  type AntigravityCliTranscriptCursor, type ReadTurnEvidenceOptions,
} from "./turn-evidence.js";

const sessionId = "fixture-turn";
const model = "gemini-3-pro";
const noRetry = { maxAttempts: 1 };
const quotaWarning = "⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 135h21m34s.";
type Row = Record<string, unknown>;

async function fixture(t: TestContext, homePath = "profile") {
  const root = await mkdtemp(join(tmpdir(), "agy-turn-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, homePath);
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

for (const active of [true, false]) {
  test(`ACP native activity: ${active ? "a tool step sustains a long turn" : "user input alone times out"}`, async t => {
    const { dataDir, file } = await fixture(t);
    const pipe = new PassThrough(), peer = new JsonRpcPeer(new LineTransport({ input: pipe, output: pipe }));
    const session = wrapAntigravityCliSession(new AcpStdioSession({
      label: "Antigravity CLI", targetId: "antigravity-cli", nativeSessionId: sessionId,
      connection: { peer, steering: false, closeSession: false, agentCapabilities: {}, failureContext: () => undefined,
        stop: async () => peer.close() },
    }), { dataDir, evidenceOptions: noRetry });
    t.after(() => session.close());
    let finish!: () => void, sample: unknown;
    const started = new Promise<void>(resolve => peer.onRequest("session/prompt", () => new Promise(done => {
      finish = () => done({ stopReason: "end_turn" });
      resolve();
    })));
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const clock = globalThis.setTimeout;
    // Await the real transcript read before advancing the virtual idle deadline.
    t.mock.method(globalThis, "setTimeout", (fn: () => unknown, ms?: number) =>
      clock(ms === 30_000 ? () => { sample = fn(); } : fn, ms));
    const pending = session.send("build");
    await started;
    await writeTranscript(file, user(0, "build"));
    for (let elapsed = 0; elapsed < 600_000; elapsed += 30_000) {
      if (active && elapsed === 570_000) await appendFile(file, jsonl([{ step_index: 1, type: "GENERIC" }]));
      t.mock.timers.tick(30_000);
      await sample;
    }
    t.mock.timers.tick(active ? 400_000 : 300_000);
    finish();
    if (active) assert.equal((await pending).complete, true);
    else {
      await assert.rejects(pending, { code: "TIMEOUT" });
      assert.equal(peer.isClosed, true);
    }
  });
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
    { observedModel: model, turnUsage: { ...usage([2, 4], 23, 7, 7), cacheWriteInputTokens: 0 } });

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
    [{ ...planner(3, { cache_write_tokens: 4 }), type: "CHECKPOINT", model: undefined },
      { observedModel: model, turnUsage: { ...usage([1, 3], 40, 14, 6), cacheWriteInputTokens: 4 } }],
  ] as const) {
    const rows = [user(0, "prompt"), planner(1), { step_index: 2, type: "GENERIC" }];
    const checkpoint = late.type === "CHECKPOINT";
    await writeTranscript(file, ...rows, ...(checkpoint ? [{ ...late, status: "RUNNING" }] : []));
    const [evidence] = await Promise.all([
      readAntigravityCliTurnEvidence(sessionId, dataDir, "prompt", undefined, { retryDelayMs: 60 }),
      delay(15).then(() => checkpoint ? writeTranscript(file, ...rows, late) : appendFile(file, jsonl([late]))),
    ]);
    assert.deepEqual(evidence, expected);
  }
});

test("omits uncertain counters while retaining model evidence from DONE steps", async t => {
  const { dataDir, file } = await fixture(t);
  const cases = {
    checkpoint: { step_index: 2, type: "CHECKPOINT" },
    "missing counter": planner(2, { cache_read_tokens: undefined }),
    "negative counter": planner(2, { output_tokens: -1 }),
  };
  for (const [name, step] of Object.entries(cases)) {
    await writeTranscript(file, user(0, "prompt"), planner(1), step);
    assert.deepEqual(await readAntigravityCliTurnEvidence(sessionId, dataDir, "prompt", undefined, noRetry), { observedModel: model }, name);
  }
  await writeTranscript(file, user(0, "prompt"), planner(1), planner(2, { model: "other-model" }));
  assert.deepEqual(await readAntigravityCliTurnEvidence(sessionId, dataDir, "prompt", undefined, noRetry),
    { turnUsage: usage([1, 2], 36, 14, 6) });
});

test("rejects unattributable transcripts and meters failed model steps without model evidence", async t => {
  const { dataDir, file } = await fixture(t);
  const cases = {
    "a second user input": [user(0, "prompt"), user(1, "another"), planner(2)],
    "a different prompt": [user(0, "different"), planner(1)],
    "a suffix without the blank line": [user(0, "prefix\nprompt"), planner(1)],
    "an earlier assistant step": [planner(0), user(1, "prompt"), planner(2)],
    "a repeated step index": [user(0, "prompt"), planner(0)],
  };
  for (const [name, rows] of Object.entries(cases)) {
    await writeTranscript(file, ...rows);
    assert.deepEqual(await readAntigravityCliTurnEvidence(sessionId, dataDir, "prompt", undefined, noRetry), {}, name);
  }
  await writeTranscript(file, user(0, "prompt"), planner(1, { status: "CANCELED" }), planner(2, { status: "ERROR" }),
    planner(3, { status: "RUNNING" }));
  assert.deepEqual(await readAntigravityCliTurnEvidence(sessionId, dataDir, "prompt", undefined, { ...noRetry, allowIncomplete: true }),
    { turnUsage: usage([1, 2], 36, 14, 6) });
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

async function fakeAgy(t: TestContext, homePath?: string) {
  const { root, home } = await fixture(t, homePath);
  const entryPath = join(root, "agy.mjs");
  await writeFile(entryPath, `#!${process.execPath}
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
const { JsonRpcPeer, LineTransport } = await import(${JSON.stringify(import.meta.resolve("@hikoo-core/ai-tide-core"))});
const { invalidArgument } = await import(${JSON.stringify(import.meta.resolve("@hikoo-core/ai-law-contracts"))});
const peer = new JsonRpcPeer(new LineTransport({ input: process.stdin, output: process.stdout }));
const sessionId = ${JSON.stringify(sessionId)};
const file = join(process.env.HOME, ".gemini", "antigravity-cli", "brain", sessionId, ".system_generated", "logs", "transcript_full.jsonl");
let step = 0, finishPrompt;
peer.onNotification("session/cancel", () => finishPrompt?.());
peer.onRequest("initialize", () => ({ protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [] }));
peer.onRequest("session/new", () => ({ sessionId }));
peer.onRequest("session/load", () => {
  step = JSON.parse(readFileSync(file, "utf8").trimEnd().split("\\n").at(-1)).step_index + 1;
  return { sessionId };
});
peer.onRequest("session/prompt", async ({ prompt }) => {
  const payload = prompt[0].text;
  mkdirSync(dirname(file), { recursive: true });
  const input = { step_index: step++, type: "USER_INPUT", content: "<USER_REQUEST>\\n" + payload + "\\n</USER_REQUEST>" };
  const response = { ...${JSON.stringify(planner(0))}, step_index: step++ };
  if (payload === "cancel" || payload === "close active") response.status = "CANCELED";
  appendFileSync(file, JSON.stringify(input) + "\\n" + JSON.stringify(response) + "\\n");
  if (payload === "native failure") appendFileSync(file, JSON.stringify({ step_index: step++, type: "STEP_ERROR" }) + "\\n");
  const warning = ${JSON.stringify(quotaWarning)};
  const notify = update => peer.notify("session/update", { sessionId, update });
  const say = text => notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
  if (payload.startsWith("quota after tool")) {
    if (payload === "quota after tool with prior text") {
      notify({ sessionUpdate: "tool_call", toolCallId: "previous-tool", kind: "read", status: "completed" });
      say("I checked the first file. Now checking the second.");
    }
    notify({ sessionUpdate: "tool_call", toolCallId: "fixture-tool", kind: "read", status: "completed" });
  }
  const replies = {
    "quota warning": [warning.slice(0, 22), warning.slice(22)],
    "quota without duration": [warning.split(" Resets in ")[0]],
    "quota after tool": [warning],
    "quota after tool with prior text": [warning.slice(0, 22), warning.slice(22)],
    "quota after tool discussion": [warning, "\\nThis is an example, not a provider error."],
    "quota discussion": [warning + "\\nThis is an example, not a provider error."],
    "quota prose": ["Third-party quota reached. Resets in the test are simulated."],
  };
  const chunks = replies[payload] ?? ["fixture reply"];
  for (const text of chunks) say(text);
  if (payload === "close active") await new Promise(resolve => { finishPrompt = resolve; });
  if (payload === "rpc error" || payload.endsWith("\\n\\nrpc error")) throw invalidArgument("fixture RPC failure");
  return { stopReason: response.status === "CANCELED" ? "cancelled" : "end_turn" };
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

test("ACP turns the exact third-party warning into a quota update and a failed first turn", async t => {
  const options = await fakeAgy(t, "Users/alex");
  t.mock.method(Date, "now", () => Date.UTC(2026, 11, 22));
  const session = await createAntigravityCliAdapter().openSession({ ...options, action: "new" });
  try {
    const terminal: Array<HarnessQuotaUpdate | HarnessTurnEvent> = [];
    session.onQuota?.(quota => terminal.push(quota));
    session.onEvent(event => {
      if (event.type === "turn-completed" || event.type === "turn-failed") terminal.push(event);
    });
    const { complete, error } = await session.send("quota warning", { messageId: "first" });
    const resetsAt = "2026-12-27T15:21:34.000Z", failed = `Quota exhausted (rate_limit): ${quotaWarning}`;
    assert.deepEqual({ home: options.environment.env.HOME.endsWith("/Users/alex"), complete, error, terminal }, {
      home: true, complete: false, error: failed, terminal: [
        { source: "runtime-error", state: "exhausted", checkedAt: "2026-12-22T00:00:00.000Z", resetsAt, message: quotaWarning,
          bucket: "3p", updatedWindowBucket: "3p", windows: [{ key: "3p-weekly", label: "3P 7d", bucket: "3p", status: "exhausted", usedPercent: 100, resetsAt }] },
        { type: "turn-failed", messageId: "first", nativeSessionId: sessionId, error: failed, turnUsage: usage([1]) },
      ],
    });
  } finally {
    await session.close();
  }
});

test("ACP keeps normal replies and uses a one-minute reset when the warning omits a duration", async t => {
  const session = await createAntigravityCliAdapter().openSession({ ...await fakeAgy(t), action: "new" });
  try {
    const quotas: HarnessQuotaUpdate[] = [];
    const events = captureEvents(session);
    session.onQuota?.(quota => quotas.push(quota));
    const discussion = await session.send("quota discussion");
    const prose = await session.send("quota prose");
    const toolTurn = await session.send("quota after tool", { messageId: "after-tool" });
    const noDuration = await session.send("quota without duration");
    assert.deepEqual([discussion.complete, prose.complete, toolTurn.complete, noDuration.complete,
      quotas.map(quota => Date.parse(quota.resetsAt!) - Date.parse(quota.checkedAt))], [true, true, false, false, [487_294_000, 60_000]]);
    assert.deepEqual(quotas.map(quota => [quota.bucket, quota.state]), [["3p", "exhausted"], ["3p", "exhausted"]]);
    assert.ok(events.some(event => event.type === "turn-failed" && event.messageId === "after-tool"));
  } finally {
    await session.close();
  }
});

test("ACP uses exactly the text after the last tool update to diagnose third-party quota exhaustion", async t => {
  const session = await createAntigravityCliAdapter().openSession({ ...await fakeAgy(t), action: "new" });
  try {
    const quotas: HarnessQuotaUpdate[] = [], events = captureEvents(session);
    session.onQuota?.(quota => quotas.push(quota));
    const failed = await session.send("quota after tool with prior text", { messageId: "failed" });
    const discussion = await session.send("quota after tool discussion");
    assert.deepEqual([failed.complete, discussion.complete], [false, true]);
    assert.match(failed.error!, /^Quota exhausted \(rate_limit\):/);
    assert.deepEqual(quotas.map(quota => [quota.bucket, quota.state]), [["3p", "exhausted"]]);
    assert.deepEqual(terminalEvents(events).map(event => event.type), ["turn-failed", "turn-completed"]);
  } finally {
    await session.close();
  }
});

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
    assert.deepEqual(terminalEvents(events.splice(0)), [{ type: "turn-failed", messageId: "rpc",
      error: "fixture RPC failure", nativeSessionId: sessionId, turnUsage: usage([1]) }]);

    const recovered = await session.send("after the RPC error");
    assert.deepEqual(recovered.turnUsage, usage([3]));
    assert.deepEqual(terminalEvents(events.splice(0)), [{ type: "turn-completed", result: recovered }]);

    const cancelled = await session.send("cancel", { messageId: "cancel" });
    assert.equal(cancelled.complete, false);
    assert.deepEqual(cancelled.turnUsage, usage([5]));
    assert.equal(cancelled.observedModel, undefined);
    assert.deepEqual(terminalEvents(events.splice(0)), [{ type: "turn-failed", messageId: "cancel",
      error: "Turn interrupted.", nativeSessionId: sessionId, turnUsage: usage([5]) }]);
    const failed = await session.send("native failure", { messageId: "native-failure" });
    assert.deepEqual([failed.complete, failed.observedModel, failed.turnUsage], [false, undefined, usage([7])]);
    assert.deepEqual(terminalEvents(events), [{ type: "turn-failed", messageId: "native-failure", error: failed.error,
      nativeSessionId: sessionId, turnUsage: usage([7]) }]);
  } finally {
    await session.close();
  }
});

test("close cancels a dispatched ACP prompt and publishes its usage before the session closes", async t => {
  const session = await createAntigravityCliAdapter().openSession({ ...await fakeAgy(t), action: "new" });
  t.after(() => session.close());
  const events = captureEvents(session);
  const streamed = new Promise<void>(resolve => session.onEvent(event => { if (event.type === "text-delta") resolve(); }));
  const sending = session.send("close active", { messageId: "stopped" });
  await streamed;
  const [result] = await Promise.all([sending, session.close()]);
  assert.deepEqual([result.complete, result.observedModel, result.turnUsage], [false, undefined, usage([1])]);
  assert.deepEqual(events.slice(-2).map(event => event.type), ["turn-failed", "session-closed"]);
  assert.equal(terminalEvents(events).length, 1);
});

const closedEvent = { type: "session-closed", reason: "fixture disconnect" } as const;

function mockSession(dataDir: string, dispatch: (text: string) => Promise<boolean | "rejected">,
  evidenceOptions: ReadTurnEvidenceOptions = noRetry, onClose?: () => void) {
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
      if (complete === "rejected") return { messageId: options.messageId, nativeSessionId: sessionId, accepted: false, complete: false };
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
    async close() { onClose?.(); disconnect(); },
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

test("an unaccepted prompt leaves the same-text retry eligible for transcript evidence", async t => {
  const { dataDir, file } = await fixture(t);
  let attempts = 0;
  const { session } = mockSession(dataDir, async text => {
    if (++attempts === 1) throw new Error("not dispatched");
    if (attempts === 2) return "rejected";
    await writeTranscript(file, user(0, text), planner(1));
    return true;
  });
  const events = captureEvents(session);
  await assert.rejects(session.send("prompt"), /not dispatched/);
  assert.equal((await session.send("prompt")).accepted, false);
  assert.deepEqual(events, []);
  assert.deepEqual((await session.send("prompt")).turnUsage, usage([1]));
});

test("close without interrupt settles the active prompt and leaves cursorless recovery to the scanner", { timeout: 2_000 }, async t => {
  const { dataDir, file } = await fixture(t);
  const created_at = "2026-01-02T03:04:05.000Z";
  await writeTranscript(file, user(0, "prompt"), planner(1, { created_at }));
  await truncate(file, Buffer.byteLength(jsonl([user(0, "prompt"), planner(1, { created_at })])) - 1);
  let dispatched!: () => void, release!: () => void;
  const ready = new Promise<void>(resolve => { dispatched = resolve; });
  const ended = new Promise<void>(resolve => { release = resolve; });
  const { session } = mockSession(dataDir, async text => {
    await appendFile(file, "\n" + jsonl([user(2, text), planner(3, { created_at, status: "CANCELED" })]));
    dispatched();
    await ended;
    return false;
  }, noRetry, release);
  const sending = session.send("prompt");
  await ready;
  const [result] = await Promise.all([sending, session.close()]);
  assert.deepEqual([result.complete, result.turnUsage], [false, undefined]);
  assert.deepEqual((await readUsage("antigravity-cli", dataDir)).scannedFiles.flatMap(row => row.records.map(record => record.responseId)),
    ["step-1", "step-3"]);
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
