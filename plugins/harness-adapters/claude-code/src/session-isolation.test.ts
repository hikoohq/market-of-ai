import * as assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import { EventEmitter, getEventListeners } from "node:events";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import type { HarnessEnvironmentSpec, HarnessTurnEvent, HarnessTurnResult, PluginContext } from "@hikoo-core/ai-law-contracts";
import { LineTransport } from "@hikoo-core/ai-tide-core";
import { serveHarnessAdapter } from "@hikoo-core/ai-tide-core/adapter";
import { ClaudeCodeAdapter } from "./index.js";
import { ClaudeQuotaTracker } from "./quota.js";
import { ClaudeStreamSession } from "./session.js";

type Closed = Extract<HarnessTurnEvent, { type: "session-closed" }>;

test("Claude sends native usage on an error result and on abort before resetting the stream", async t => {
  const tempDir = await mkdtemp(join(tmpdir(), "claude-stopped-usage-"));
  const child = new ChildProcess(), stdin = new PassThrough(), stdout = new PassThrough();
  child.stdin = stdin;
  child.stdout = stdout;
  const session = new ClaudeStreamSession({ child, transport: new LineTransport({ input: stdout, output: stdin }),
    nativeSessionId: "fixture", configDir: tempDir, tempDir });
  t.after(() => session.close());
  const events: HarnessTurnEvent[] = [];
  session.onEvent(event => events.push(event));
  const write = (frame: object) => stdout.write(JSON.stringify(frame) + "\n");
  const receipt = (messageId: string) => write({ type: "assistant", user_message_uuid: messageId, message: {
    id: "reply-" + messageId, model: "fixture-model", usage: { input_tokens: 8, output_tokens: 2 }, content: [],
  } });
  const result = session.send("error", { messageId: "error" });
  receipt("error");
  write({ type: "result", user_message_uuid: "error", is_error: true, subtype: "error_during_execution", result: "failed" });
  const reply = await result;
  assert.deepEqual([reply.complete, reply.toolObservable, reply.observedModel, reply.turnUsage?.responseIds],
    [false, undefined, undefined, ["reply-error"]]);
  const merged = session.send("merged", { messageId: "merged" });
  receipt("merged");
  write({ type: "result", user_message_uuids: ["merged", "steered"], is_error: false, subtype: "success" });
  const completed = await merged;
  assert.deepEqual([completed.complete, completed.servedModel, completed.observedModel, completed.toolObservable, completed.turnUsage?.responseIds],
    [true, "fixture-model", undefined, undefined, ["reply-merged"]]);
  const controller = new AbortController();
  const stopped = assert.rejects(session.send("stop", { messageId: "stop", signal: controller.signal }), /Turn aborted/);
  receipt("stop");
  controller.abort();
  await stopped;
  assert.deepEqual(events.filter(event => event.type === "turn-failed").map(event => event.turnUsage?.responseIds),
    [["reply-error"], ["reply-stop"]]);
});

test("Claude startup and turn failures leave other sessions in the adapter available", {
  timeout: 8_000, skip: process.platform === "win32",
}, async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "claude-isolation-"));
  const entryPath = join(cwd, "fixture.cjs");
  await writeFile(entryPath, `#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] === "--version") return console.log("2.1.330 (Claude Code)");
const prompt = args[args.indexOf("--append-system-prompt-file") + 1];
if (process.env.CLAUDE_FIXTURE_EARLY_EXIT) {
  require("node:fs").writeFileSync("early-prompt", prompt);
  process.exit(4);
}
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { type, uuid } = JSON.parse(line);
  if (type === "control_request") return;
  if (uuid === "crash" || uuid === "normal") return process.exit(uuid === "crash" ? 1 : 0);
  if (uuid === "malformed") {
    console.log('{"type":"result"');
    console.log(JSON.stringify({ type: "system", subtype: "init", slash_commands: [] }));
    return;
  }
  const is_error = uuid === "bad-frame";
  console.log(JSON.stringify({ type: "result", user_message_uuid: uuid, is_error,
    subtype: is_error ? "error_during_execution" : "success", result: is_error ? "faulty result" : prompt }));
});
`, { mode: 0o755 });
  const consumeError = ClaudeQuotaTracker.prototype.consumeRateLimitError;
  t.mock.method(ClaudeQuotaTracker.prototype, "consumeRateLimitError", function (this: ClaudeQuotaTracker, ...args: Parameters<typeof consumeError>) {
    if (args[1] === "faulty result") throw new Error("Result handler failed");
    return consumeError.apply(this, args);
  });
  const events = new EventEmitter();
  const worker = serveHarnessAdapter(new ClaudeCodeAdapter(), { host: {
    emitEvent: (topic, payload) => { events.emit(topic, payload); },
  } } as PluginContext);
  t.after(async () => { await worker.dispose?.(); await rm(cwd, { recursive: true, force: true }); });
  const open = async (environment: HarnessEnvironmentSpec = {}) => (await worker.methods!["adapter.session.open"]({ options: {
    entryPath, cwd, action: "new", environment: { configDir: join(cwd, "config"), ...environment }, systemPrompt: "Fixture prompt",
  } }) as { id: string }).id;
  const send = async (id: string, messageId: string) =>
    await worker.methods!["adapter.session.send"]({ id, text: "fixture", messageId }) as HarnessTurnResult;
  const healthy = await open();
  await assert.rejects(open({ accountDir: join(cwd, "account"), env: { CLAUDE_FIXTURE_EARLY_EXIT: "1" } }),
    { code: "UNAVAILABLE", message: /code=4/ });
  await assert.rejects(stat(await readFile(join(cwd, "early-prompt"), "utf8")), { code: "ENOENT" });
  assert.equal((await send(healthy, "after-startup-failure")).complete, true);

  for (const [mode, reason] of [
    ["crash", /code=1/], ["bad-frame", /Result handler failed/], ["normal", /code=0, signal=null/],
    ["malformed", /Claude Code interrupt timed out/],
  ] as const) {
    const faulty = await open();
    const { text: prompt } = await send(faulty, "inspect");
    assert.ok(prompt && (await stat(prompt)).isFile());
    const closed = new Promise<Closed>(resolve => {
      const listener = ({ id, event }: { id: string; event: HarnessTurnEvent }) => {
        if (id !== faulty || event.type !== "session-closed") return;
        events.off("adapter.session.event", listener);
        resolve(event);
      };
      events.on("adapter.session.event", listener);
    });
    if (mode === "malformed") {
      const processed = new Promise<void>(resolve => {
        const listener = ({ id, event }: { id: string; event: HarnessTurnEvent }) => {
          if (id !== faulty || event.type !== "commands") return;
          events.off("adapter.session.event", listener);
          resolve();
        };
        events.on("adapter.session.event", listener);
      });
      const rejected = assert.rejects(send(faulty, mode), { code: "UNAVAILABLE", message: reason });
      await processed;
      const timer = globalThis.setTimeout;
      t.mock.method(globalThis, "setTimeout", (callback: () => void, timeout?: number) =>
        timer(callback, timeout === 10_000 ? 20 : timeout));
      await assert.rejects(async () => worker.methods!["adapter.session.interrupt"]({ id: faulty }), { code: "TIMEOUT", message: reason });
      await rejected;
    } else await assert.rejects(send(faulty, mode), reason);
    assert.match((await closed).reason ?? "", reason);
    assert.throws(() => worker.methods!["adapter.session.status"]({ id: faulty }), { code: "NOT_FOUND" });
    await assert.rejects(stat(prompt), { code: "ENOENT" });
    assert.equal((await send(healthy, "next-" + mode)).complete, true);
  }
});

test("repeated child and pipe errors settle a pending send and interrupt and replay the closure", { timeout: 5_000 }, async t => {
  const tempDir = await mkdtemp(join(tmpdir(), "claude-pipe-error-"));
  const child = new ChildProcess(), stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
  child.stdin = stdin;
  child.stdout = stdout;
  child.stderr = stderr;
  const session = new ClaudeStreamSession({ child, transport: new LineTransport({ input: stdout, output: stdin }),
    nativeSessionId: "fixture", configDir: tempDir, tempDir });
  t.after(() => session.close());
  stderr.emit("error", new Error("stderr pipe failed"));
  assert.equal((await session.status()).state, "idle");
  const controller = new AbortController();
  const send = assert.rejects(session.send("in flight", { signal: controller.signal }), /EPIPE/);
  const interrupt = assert.rejects(session.interrupt(), /EPIPE/);
  stdin.emit("error", new Error("EPIPE"));
  stdin.emit("error", new Error("second EPIPE"));
  stdout.emit("error", new Error("stdout closed"));
  child.emit("error", new Error("child teardown"));
  await Promise.all([send, interrupt, session.close()]);
  assert.deepEqual(getEventListeners(controller.signal, "abort"), []);
  const closed = await new Promise<HarnessTurnEvent>(resolve => session.onEvent(resolve));
  assert.deepEqual(closed, { type: "session-closed", reason: "Claude Code stream closed: EPIPE" });
  await assert.rejects(stat(tempDir), { code: "ENOENT" });
});
