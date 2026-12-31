import { strict as assert } from "node:assert";
import { existsSync } from "node:fs";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { isVortexError, type HarnessTurnEvent } from "@hikoo-core/ai-law-contracts";
import { JsonRpcPeer } from "@hikoo-core/ai-tide-core";
import { CodexAdapter } from "./index.js";
import { appServer, temporary } from "./test/fixture.js";

async function desktopSession(t: TestContext) {
  const home = await realpath(await temporary(t));
  const codexHome = join(home, ".codex");
  const sessions = join(codexHome, "sessions"), rollout = join(sessions, "rollout-fixture-desktop.jsonl");
  const queued = join(home, "queued.json");
  const rpcRecovered = join(home, "rpc-recovered");
  await mkdir(sessions, { recursive: true });
  await writeFile(rollout, JSON.stringify({ type: "session_meta", payload: { id: "desktop" } }) + "\n");
  const entryPath = await appServer(home, `
const queued = ${JSON.stringify(queued)};
const rollout = ${JSON.stringify(rollout)};
const rpcRecovered = ${JSON.stringify(rpcRecovered)};
const append = (type, payload) => fs.appendFileSync(rollout, JSON.stringify({ type, payload }) + "\\n");
const event = (type, turn_id) => append("event_msg", { type, turn_id });
const load = () => fs.existsSync(queued) ? JSON.parse(fs.readFileSync(queued)) : [];
const turnStatus = (turn, last) => {
  if (turn !== last || turn.text === "retry") return "completed";
  if (turn.text === "lagging") return "inProgress";
  if (turn.text === "streaming") return turn.polls >= 12 ? "completed" : "inProgress";
  if (turn.text === "progress" && turn.polls >= 9) return "completed";
  if (turn.text === "progress" && turn.polls < 6) return "inProgress";
  return "interrupted";
};
if (process.argv[2] === "queue") {
  const text = process.argv.find(arg => arg.startsWith("--message=")).slice("--message=".length);
  const turns = load(), id = "turn-" + turns.length;
  event("task_started", id);
  const usage = { input_tokens: 7, output_tokens: 2 };
  append("token_usage_record", { turn_id: id, thread_id: "desktop", response_id: id + "-reply", usage, turn_token_usage: usage });
  if (text === "stop" || text === "lagging") event("turn_aborted", id);
  if (text === "next started") event("task_started", "turn-next");
  if (text === "retry") event("task_complete", id);
  turns.push({ text, id, polls: 0 });
  fs.writeFileSync(queued, JSON.stringify(turns));
  process.exit(0);
}
read(msg => {
  if (msg.method === "thread/resume")
    return send({ id: msg.id, error: { code: -32600, message: "thread already has an active writer" } });
  if (msg.method === "turn/interrupt") {
    const last = load().at(-1);
    if (msg.params.threadId !== "desktop" || last?.id !== msg.params.turnId || last.text === "streaming")
      return send({ id: msg.id, error: { code: -32600, message: "not the active writer" } });
    event("turn_aborted", last.id);
    return reply(msg);
  }
  if (msg.method !== "thread/read") return;
  const turns = load();
  const last = turns.at(-1);
  if (msg.params.includeTurns && last) {
    last.polls++;
    fs.writeFileSync(queued, JSON.stringify(turns));
    if (last.text === "stall") event("running", "unrelated-turn");
    if (last.text === "hung read" || (last.text === "rpc timeout" && !fs.existsSync(rpcRecovered))) return;
    if (last.text === "progress") {
      if (last.polls < 9) event("running", last.id);
      if (last.polls === 8) {
        event("turn_aborted", last.id);
        event("task_complete", last.id);
      }
    }
  }
  reply(msg, { thread: { id: "desktop", path: rollout, turns: turns.map(turn => ({
    id: turn.id, status: turnStatus(turn, last),
    items: [
      { type: "userMessage", content: [{ type: "text", text: turn.text }] },
      { id: turn.id + "-reply", type: "agentMessage", text: turn.text === "streaming" ? "reply" + ".".repeat(turn.polls) : "reply" },
    ],
  })) } });
});
`);
  const adapterOptions = { pollIntervalMs: 80, idleTimeoutMs: 600 };
  const session = await new CodexAdapter(adapterOptions).openSession({
    entryPath, cwd: home, action: "resume", nativeSessionId: "desktop",
    environment: { env: { HOME: home, CODEX_HOME: codexHome } },
  });
  t.after(() => session.close());
  const events: HarnessTurnEvent[] = [];
  session.onEvent(event => events.push(event));
  const send = (text: string) => session.send(text, { signal: AbortSignal.timeout(8_000) });
  return { session, send, events, queued, rollout, rpcRecovered };
}

test("M-32 settles the last Desktop turn from its rollout abort evidence", { timeout: 20_000 }, async t => {
  const { session, send, events } = await desktopSession(t);
  for (const prompt of ["stop", "next started"]) {
    const result = await send(prompt);
    assert.deepEqual([result.accepted, result.complete, result.error], [true, false, "Turn interrupted."]);
    assert.equal(result.turnUsage?.outputTokens, 2);
    assert.equal((await session.status()).state, "idle");
  }
  assert.deepEqual(events.filter(event => event.type === "turn-failed").map(event => event.error),
    ["Turn interrupted.", "Turn interrupted."]);
});

test("W16-M01 a matching rollout abort settles a stale inProgress turn and permits retry", async t => {
  const { session, send } = await desktopSession(t);
  const result = await send("lagging");
  assert.deepEqual([result.accepted, result.complete, result.error, (await session.status()).state],
    [true, false, "Turn interrupted.", "idle"]);
  assert.equal((await send("retry")).complete, true);
});

test("M-32 local interrupt waits for queue polling to settle and permits a new turn", { timeout: 20_000 }, async t => {
  const { session, send, events, rollout } = await desktopSession(t);
  const matched = new Promise<void>(resolve => session.onEvent(event => {
    if (event.type === "text-delta") resolve();
  }));
  const sending = send("local stop");
  void sending.catch(() => undefined);
  await matched;
  await session.interrupt!();
  assert.equal((await session.status()).state, "idle");
  const result = await sending;
  assert.deepEqual([result.accepted, result.complete, result.error, result.turnUsage?.outputTokens], [true, false, "Turn interrupted.", 2]);
  assert.match(await readFile(rollout, "utf8"), /"turn_aborted","turn_id":"turn-0"/);
  assert.equal(events.filter(event => event.type === "turn-failed").length, 1);
  assert.equal((await send("retry")).complete, true);
});

test("Desktop refusal keeps tracking the accepted turn instead of reporting a local cancellation", async t => {
  const { session, send } = await desktopSession(t);
  const matched = new Promise<void>(resolve => session.onEvent(event => {
    if (event.type === "text-delta") resolve();
  }));
  const sending = send("streaming");
  await matched;
  await assert.rejects(session.interrupt!(), /Codex Desktop/);
  assert.equal((await session.status()).state, "running");
  assert.equal((await sending).complete, true);
});

test("interrupt while reconnecting never submits turn/start after thread/resume", async t => {
  const home = await temporary(t), starts = join(home, "starts");
  const entryPath = await appServer(home, `
read(msg => {
  if (msg.method === "thread/read" || msg.method === "thread/resume") return reply(msg, { thread: { id: "mine" } });
  if (msg.method === "turn/start") {
    fs.appendFileSync(${JSON.stringify(starts)}, msg.params.input[0].text);
    reply(msg, { turn: { id: "sent", status: "completed" } });
  }
});`);
  const session = await new CodexAdapter().openSession({ entryPath, cwd: home, action: "resume", nativeSessionId: "mine",
    environment: { env: { HOME: home, CODEX_HOME: home } } });
  t.after(() => session.close());
  const pending = session.send("cancelled");
  await session.interrupt!();
  const result = await pending;
  assert.deepEqual([result.accepted, result.complete, result.error], [false, false, "Turn interrupted."]);
  assert.equal((await session.send("retry")).complete, true);
  assert.equal(await readFile(starts, "utf8"), "retry");
});

test("M-32 interrupt during acquisition does not submit to the Desktop queue", { timeout: 20_000 }, async t => {
  const { session, send, events, queued } = await desktopSession(t);
  const pending = send("do not submit");
  void pending.catch(() => undefined);
  await session.interrupt!();
  const result = await pending;
  assert.deepEqual([result.accepted, result.complete, result.error], [false, false, "Turn interrupted."]);
  await assert.rejects(readFile(queued), { code: "ENOENT" });
  assert.equal(events.filter(event => event.type === "turn-failed").length, 1);
  assert.equal((await session.status()).state, "idle");
});

test("M-32 target rollout progress renews the deadline but unrelated growth and hung reads do not", { timeout: 20_000 }, async t => {
  const { session, send, events, rollout } = await desktopSession(t);
  const deliveryUnverified = { code: "UNAVAILABLE",
    details: { code: "DELIVERY_UNVERIFIED", engineName: "Codex", deliveryUncertain: true } };
  await assert.rejects(send("stall"), deliveryUnverified);
  assert.match(await readFile(rollout, "utf8"), /unrelated-turn/);
  const failure = events.find(event => event.type === "turn-failed");
  assert.equal(failure?.turnUsage?.outputTokens, 2);
  assert.equal((await session.status()).state, "idle");
  const progressing = await send("progress");
  assert.equal(progressing.complete, true);
  await assert.rejects(send("hung read"), deliveryUnverified);
  assert.equal((await session.status()).state, "idle");
});

test("M-32 B-2 reports uncertain delivery when the queued read RPC times out first", { timeout: 20_000 }, async t => {
  const { session, send, queued, rpcRecovered } = await desktopSession(t);
  const call = JsonRpcPeer.prototype.call;
  let shortened = false;
  let rpcTimedOut = false;
  t.mock.method(JsonRpcPeer.prototype, "call", function<TResult>(
    this: JsonRpcPeer, method: string, params?: Record<string, unknown>, timeoutMs?: number,
  ): Promise<TResult> {
    if (method === "thread/read" && params?.includeTurns && existsSync(queued) && !shortened) {
      shortened = true;
      return (call.call(this, method, params, 60) as Promise<TResult>).catch((error: unknown) => {
        rpcTimedOut = isVortexError(error) && error.code === "TIMEOUT" && error.details?.method === "thread/read";
        throw error;
      });
    }
    return call.call(this, method, params, timeoutMs) as Promise<TResult>;
  });

  await assert.rejects(send("rpc timeout").catch((error: unknown) => {
    if (isVortexError(error)) t.diagnostic(JSON.stringify({ code: error.code, details: error.details }));
    throw error;
  }), {
    code: "UNAVAILABLE", details: { code: "DELIVERY_UNVERIFIED", engineName: "Codex", deliveryUncertain: true },
  });
  assert.equal(rpcTimedOut, true);
  assert.deepEqual(JSON.parse(await readFile(queued, "utf8")).map((turn: { text: string }) => turn.text), ["rpc timeout"]);
  assert.equal((await session.status()).state, "idle");
  await writeFile(rpcRecovered, "");
  assert.equal((await send("retry")).complete, true);
});

test("M-32 R-2 visible streaming progress renews the watchdog without rollout growth", { timeout: 20_000 }, async t => {
  const { session, send, events } = await desktopSession(t);
  assert.equal((await send("streaming")).complete, true);
  assert.equal(events.filter(event => event.type === "text-delta").map(event => event.delta).join(""), "reply" + ".".repeat(12));
  assert.equal((await session.status()).state, "idle");
});
