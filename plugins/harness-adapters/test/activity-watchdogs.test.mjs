import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { DshAcpSession } from "../dsh/dist/session.js";
import { KimiAcpSession } from "../kimi/dist/session.js";
import { OpenCodeAcpSession } from "../opencode/dist/v2/session.js";
import { PiRpcSession } from "../pi-cli/dist/rpc-session.js";
import { ZcodeSession } from "../zcode/dist/session.js";
import { JsonRpcPeer, LineTransport } from "../dsh/node_modules/@hikoo-core/ai-tide-core/dist/index.js";

const idleTimeoutMs = 20;
const sessionId = "ses_fixture";
const permissionOptions = [{ kind: "reject_once", optionId: "deny" }, { kind: "allow_once", optionId: "allow" }];
const permissionTool = { name: "mcp__hikoo-group-chat__send_message", toolCallId: "fixture" };

async function temporary(t) {
  const root = await mkdtemp(join(tmpdir(), "market-activity-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function acpFixture(t, create) {
  const cwd = await temporary(t);
  const input = new PassThrough(), output = new PassThrough();
  const peer = new JsonRpcPeer(new LineTransport({ input, output }));
  const remote = new JsonRpcPeer(new LineTransport({ input: output, output: input }));
  const stop = t.mock.fn(async () => peer.close());
  let finish;
  const started = new Promise(resolve => {
    remote.onRequest("session/prompt", params => new Promise(done => {
      finish = () => done({ stopReason: "end_turn" });
      resolve(params);
    }));
  });
  const session = create({ peer, stop, closeSession: false, failureContext: () => undefined }, {
    entryPath: join(cwd, "absent-export-command"), cwd, nativeSessionId: sessionId,
    environment: { homeDir: cwd, configDir: cwd, dataDir: cwd },
  });
  const notices = [];
  session.onEvent(event => { if (event.type === "notice") notices.push(event); });
  t.after(() => { finish?.(); peer.close(); remote.close(); });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const result = session.send("run");
  assert.equal((await started).sessionId, sessionId);
  return {
    peer, remote, result, stop, finish, notices,
    update: (id = sessionId, update = { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "working" } }) =>
      remote.notify("session/update", { sessionId: id, update }),
    permission: params => remote.call("session/request_permission", { toolCall: permissionTool, ...params }),
  };
}

for (const [name, create] of [
  ["DSH", (connection, history) => new DshAcpSession(connection, sessionId, history, [], new Set(["hikoo-group-chat"]), undefined, undefined, idleTimeoutMs)],
  ["Kimi", connection => new KimiAcpSession(connection, sessionId, { idleTimeoutMs })],
  ["OpenCode v2", (connection, history) => new OpenCodeAcpSession(connection, sessionId, history, [], {}, undefined, {}, idleTimeoutMs)],
]) {
  test(`${name} ACP renews the idle deadline on updates and permission requests`, { timeout: 5_000 }, async t => {
    const fixture = await acpFixture(t, create);
    t.mock.timers.tick(15);
    fixture.update();
    t.mock.timers.tick(15);
    await fixture.permission({ sessionId, options: permissionOptions });
    t.mock.timers.tick(15);
    assert.equal(fixture.stop.mock.callCount(), 0);
    fixture.finish();
    const outcome = await fixture.result;
    assert.equal(outcome.complete, true);
    assert.equal(outcome.text, "working");
    t.mock.timers.tick(40);
    assert.equal(fixture.peer.isClosed, false);
  });

  test(`${name} ACP ignores empty updates and permissions without valid options or a matching session`, { timeout: 5_000 }, async t => {
    const fixture = await acpFixture(t, create);
    const failed = assert.rejects(fixture.result, { code: "TIMEOUT", message: /without session activity/ });
    t.mock.timers.tick(15);
    fixture.update("other");
    fixture.update(sessionId, {});
    fixture.update(sessionId, { sessionUpdate: " " });
    assert.deepEqual(await fixture.permission({ sessionId: "other", options: permissionOptions }), { outcome: { outcome: "cancelled" } });
    assert.deepEqual(fixture.notices, []);
    assert.deepEqual(await fixture.permission({ sessionId, options: [{ kind: "allow_once", optionId: " " }] }), { outcome: { outcome: "cancelled" } });
    await fixture.permission({ options: permissionOptions });
    t.mock.timers.tick(5);
    await failed;
    assert.equal(fixture.stop.mock.callCount(), 1);
    assert.equal(fixture.peer.isClosed, true);
  });
}

async function piFixture(t, { idle = idleTimeoutMs, ack = true, compact = false } = {}) {
  const cwd = await temporary(t);
  const script = `
    const output = frame => console.log(JSON.stringify(frame));
    let compactRequest;
    require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
      const { id, type, event } = JSON.parse(line);
      if (type === "prompt" && !${ack}) return;
      if (type === "compact") { compactRequest = id; return; }
      if (type === "fixture_pending") return;
      if (type === "fixture_event") {
        if (event.type === "fixture_compact_done") {
          output({ type: "response", id: compactRequest, command: "compact", success: true, data: { summary: "compacted" } });
        } else {
          output(event);
        }
      }
      output({ type: "response", id, command: type, success: true });
    });
  `;
  const cleanup = t.mock.fn(async () => {});
  const session = new PiRpcSession("pi-cli", { command: process.execPath, cwd,
    args: ["-e", script], env: { PI_CODING_AGENT_DIR: cwd } }, cleanup, idle);
  t.after(() => session.close());
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const result = compact ? session.invokeCommand("compact") : session.send("run");
  const frame = event => session.command({ type: "fixture_event", event });
  await session.command({ type: "fixture_barrier" });
  return { session, result, frame, cleanup };
}

test("Pi RPC renews the deadline on progress frames", { timeout: 5_000 }, async t => {
  const { session, result, frame } = await piFixture(t);
  t.mock.timers.tick(15);
  await frame({ type: "tool_execution_start", toolName: "read" });
  t.mock.timers.tick(15);
  await frame({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "working" } });
  t.mock.timers.tick(15);
  await frame({ type: "agent_settled" });
  assert.equal((await result).text, "working");
  t.mock.timers.tick(40);
  assert.equal((await session.status()).state, "idle");
});

test("Pi RPC retires a silent process and settles its active turn", { timeout: 5_000 }, async t => {
  const { session, result, frame, cleanup } = await piFixture(t);
  t.mock.timers.tick(15);
  await frame({ type: "keepalive" });
  await frame({ type: "message_update", assistantMessageEvent: {} });
  await frame({ type: "tool_execution_update", toolName: " " });
  await frame({ type: "message_end" });
  await frame({ type: "agent_end", willRetry: "no" });
  await session.command({ type: "fixture_barrier" });
  t.mock.timers.tick(5);
  const outcome = await result;
  assert.equal(outcome.complete, false);
  assert.match(outcome.error, /silent for 20 ms/);
  assert.equal((await session.status()).state, "exited");
  await session.close();
  assert.equal(cleanup.mock.callCount(), 1);
});

test("Pi RPC close eagerly settles the turn and pending commands once", { timeout: 5_000 }, async t => {
  const { session, result, cleanup } = await piFixture(t, { ack: false });
  const events = [];
  session.onEvent(event => events.push(event.type));
  const pending = assert.rejects(session.command({ type: "fixture_pending" }), /process closed/i);
  const close = session.close();
  assert.equal((await result).complete, false);
  await pending;
  await close;
  await session.close();
  assert.deepEqual(events, ["turn-failed", "session-closed"]);
  assert.equal(cleanup.mock.callCount(), 1);
  t.mock.timers.tick(60_000);
  assert.equal(events.length, 2);
});

test("Pi RPC retires an unacknowledged stream before it can be reused", { timeout: 5_000 }, async t => {
  const { session, result } = await piFixture(t, { idle: 60_000, ack: false });
  t.mock.timers.tick(30_000);
  assert.match((await result).error, /command "prompt" timed out/);
  await assert.rejects(session.send("next"), /closed/);
});

test("Pi RPC bounds a missing terminal frame after an acknowledged interrupt", { timeout: 5_000 }, async t => {
  const { session, result } = await piFixture(t);
  await session.interrupt();
  t.mock.timers.tick(10_000);
  assert.equal((await result).error, "Turn interrupted.");
  await assert.rejects(session.send("next"), /closed/);
});

test("Pi RPC cancels an agent_end grace timer on further progress and accepts agent_settled", { timeout: 5_000 }, async t => {
  const { session, result, frame } = await piFixture(t, { idle: 60 });
  await frame({ type: "agent_end", messages: [] });
  t.mock.timers.tick(20);
  await frame({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "continued" } });
  t.mock.timers.tick(10);
  assert.equal((await session.status()).state, "running");
  await frame({ type: "agent_settled" });
  assert.equal((await result).text, "continued");
  assert.equal((await session.status()).state, "idle");
});

test("Pi RPC never hands a legacy stream to a second turn after fallback completion", { timeout: 5_000 }, async t => {
  const { session, result, frame } = await piFixture(t, { idle: 60 });
  await frame({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "legacy" }] } });
  await frame({ type: "agent_end", messages: [] });
  t.mock.timers.tick(20);
  await frame({ type: "message_update", assistantMessageEvent: {} });
  t.mock.timers.tick(5);
  assert.equal((await result).text, "legacy");
  await assert.rejects(session.send("next"), /closed/);
  await assert.rejects(frame({ type: "agent_settled" }), /closed/);
});

test("Pi RPC compaction can exceed five minutes with valid compaction activity", { timeout: 5_000 }, async t => {
  const { session, result, frame } = await piFixture(t, { idle: 150_000, compact: true });
  for (const event of [
    { type: "auto_compaction_start", reason: "threshold" },
    { type: "auto_compaction_end", aborted: false },
    { type: "auto_compaction_start", reason: "overflow" },
  ]) {
    t.mock.timers.tick(100_000);
    await frame(event);
  }
  t.mock.timers.tick(100_000);
  await frame({ type: "fixture_compact_done" });
  assert.equal((await result).text, "compacted");
  assert.equal((await session.status()).state, "idle");
});

test("Pi RPC compaction retires when its own activity goes silent", { timeout: 5_000 }, async t => {
  const { session, result, frame } = await piFixture(t, { compact: true });
  t.mock.timers.tick(15);
  await frame({ type: "auto_compaction_start" });
  await frame({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "unrelated" } });
  t.mock.timers.tick(5);
  assert.match((await result).error, /silent for 20 ms/);
  await assert.rejects(session.invokeCommand("compact"), /closed/);
});

function zcodeFixture(t, { stop } = {}) {
  let notify, onClose, inputId;
  const client = {
    isClosed: false,
    onNotification(fn) { notify = fn; },
    onClose(fn) { onClose = fn; },
    async stop() { this.isClosed = true; onClose(); },
    call: t.mock.fn(async (method, params) => {
      if (method === "session/send") {
        inputId = params.inputId;
        return { accepted: true, sessionId, stateRevision: 1 };
      }
      if (method === "session/stop") await stop;
      return {};
    }),
  };
  const session = new ZcodeSession(client, sessionId, undefined, undefined, undefined, undefined, undefined, idleTimeoutMs);
  t.after(() => session.close());
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const result = session.send("run");
  return { client, session, result, notify: (...args) => notify(...args),
    start: () => notify("session/event", { sessionId, turnId: "turn", type: "turn.started", payload: { inputId } }),
    complete: () => notify("session/event", { sessionId, turnId: "turn", type: "turn.completed", payload: { inputId, response: "done" } }) };
}

test("ZCode renews the deadline on same-session state and telemetry notifications", async t => {
  const { session, result, notify, start, complete, client } = zcodeFixture(t);
  await Promise.resolve();
  start();
  t.mock.timers.tick(15);
  notify("state.updated", { sessionId, scope: "session", revision: 2, reason: "prompt_started" });
  t.mock.timers.tick(15);
  notify("v4/telemetry/event", { sessionId, turnId: "turn", kind: "usage.delta", requestId: "request", inputTokens: 10 });
  t.mock.timers.tick(15);
  complete();
  assert.equal((await result).text, "done");
  t.mock.timers.tick(40);
  assert.deepEqual(client.call.mock.calls.map(call => call.arguments[0]), ["session/send"]);
  assert.equal((await session.status()).state, "idle");
});

test("ZCode stops and closes the app-server after silence in the owning session", async t => {
  const { session, result, notify, start, client } = zcodeFixture(t);
  await Promise.resolve();
  start();
  const event = { sessionId, turnId: "turn", type: "model.streaming", eventId: "progress", payload: { kind: "text_delta", delta: "working" } };
  notify("session/event", event);
  notify("state.updated", { sessionId, scope: "session", revision: 2, reason: "prompt_started" });
  const usage = { sessionId, turnId: "turn", eventId: "usage", kind: "usage.delta", requestId: "request", inputTokens: 8 };
  notify("v4/telemetry/event", usage);
  t.mock.timers.tick(15);
  notify("session/event", { sessionId: "other" });
  notify("session/event", { ...event, eventId: "old-turn", turnId: "other" });
  notify("session/event", { ...event, eventId: "old-input", payload: { ...event.payload, inputId: "old" } });
  notify("session/event", { ...event, eventId: "empty", payload: {} });
  notify("session/event", event);
  notify("state.updated", { sessionId, scope: "session", revision: 3 });
  notify("state.updated", { sessionId, inputId: "old", scope: "session", revision: 3, reason: "prompt_finished" });
  notify("state.updated", { sessionId, scope: "session", revision: 2, reason: "prompt_started" });
  notify("v4/telemetry/event", { ...usage, eventId: "other", turnId: "other" });
  notify("v4/telemetry/event", { sessionId, kind: "usage.delta" });
  notify("v4/telemetry/event", usage);
  t.mock.timers.tick(5);
  const outcome = await result;
  assert.equal(outcome.complete, false);
  assert.match(outcome.error, /silent for 20 ms/);
  await session.close();
  assert.deepEqual(client.call.mock.calls.map(call => call.arguments[0]), ["session/send", "session/stop", "session/close"]);
  assert.equal(client.isClosed, true);
});

test("ZCode retains the timed-out turn until its stop settles and rejects late completion", async t => {
  let finishStop;
  const stop = new Promise(resolve => { finishStop = resolve; });
  const { session, result, start, complete, client } = zcodeFixture(t, { stop });
  await Promise.resolve();
  start();
  t.mock.timers.tick(idleTimeoutMs);
  assert.deepEqual(client.call.mock.calls.map(call => call.arguments[0]), ["session/send", "session/stop"]);
  complete();
  await assert.rejects(session.send("next"), /already has an active turn/);
  finishStop();
  assert.match((await result).error, /silent for 20 ms/);
  await session.close();
  await assert.rejects(session.send("next"), /closed/);
  assert.deepEqual(client.call.mock.calls.map(call => call.arguments[0]), ["session/send", "session/stop", "session/close"]);
});
