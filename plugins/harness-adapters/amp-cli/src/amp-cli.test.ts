import * as assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import type { HarnessAdapter } from "@hikoo-core/ai-law-contracts";
import { createAmpCliAdapter, isSupportedAmpHelp, parseAmpVersion } from "./index.js";

test("Amp TUI discovers a unique new local thread and reads its first turn", async t => {
  const cwd = await mkdtemp(join(tmpdir(), "amp thread-")), dir = join(cwd, "amp", "threads");
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await mkdir(dir, { recursive: true });
  const adapter: HarnessAdapter = createAmpCliAdapter();
  const options = { action: "new" as const, cwd, entryPath: process.execPath, environment: { homeDir: cwd, dataDir: cwd } };
  async function add(n: number, root = cwd) {
    const id = "T-0199aaaa-bbbb-7ccc-8ddd-eeeeffff000" + n;
    await writeFile(join(dir, id + ".json"), JSON.stringify({ id, env: { initial: { trees: [{ uri: pathToFileURL(root).href }] } },
      messages: ["user", "assistant"].map((role, messageId) => ({ role, messageId, content: [{ type: "text", text: role }] })) }));
    return id;
  }
  await add(1);
  const launch = await adapter.prepareTuiLaunch!({ options, discoverNativeSession: true });
  t.after(() => launch.cleanup?.());
  await add(2, dir);
  const nativeSessionId = await add(3);
  assert.equal(await launch.discoverNativeSession?.(), nativeSessionId);
  const page = await adapter.readHistory!({ ...options, nativeSessionId, limit: 1 });
  assert.deepEqual(page.messages[0].parts, [{ type: "text", text: "assistant" }]);
  const first = await adapter.readHistory!({ ...options, nativeSessionId, beforeId: page.oldestId });
  assert.deepEqual(first.messages.map(m => m.role), ["user"]);
  await add(4);
  assert.equal(await launch.discoverNativeSession!(), undefined);
  const next = await adapter.prepareTuiLaunch!({ options, discoverNativeSession: true });
  t.after(() => next.cleanup?.());
  const alias = join(cwd, "alias"), id = "T-amp-thread-1";
  await symlink(cwd, alias, "junction");
  await writeFile(join(dir, id + ".json"), JSON.stringify({ id,
    env: { initial: { trees: [dir, alias].map(root => ({ uri: pathToFileURL(root).href })) } },
    messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }] }));
  assert.equal(await next.discoverNativeSession?.(), id);
});

test("amp-cli version, help, multi-turn stream-json threads continue, and --mcp-config injection work end to end", async (t) => {
  assert.equal(parseAmpVersion("0.0.1796702438-g53683a"), "0.0.1796702438-g53683a");
  assert.equal(parseAmpVersion("claude 1.2.3"), null);
  assert.equal(isSupportedAmpHelp("Usage: amp [options]\n  -x, --execute\n  --stream-json\n"), true);

  const root = await mkdtemp(join(tmpdir(), "amp-cli-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const callsFile = join(root, "calls.json");
  const fakeBin = join(root, "fake-amp");
  await writeFile(
    fakeBin,
    `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log("0.0.1796702438-g53683a");
  process.exit(0);
}
if (args.includes("--help")) {
  console.log("Usage: amp [options]\\n  -x, --execute <prompt>\\n  --stream-json\\n");
  process.exit(0);
}
const prev = fs.existsSync(${JSON.stringify(callsFile)}) ? JSON.parse(fs.readFileSync(${JSON.stringify(callsFile)}, "utf8")) : [];
prev.push(args);
fs.writeFileSync(${JSON.stringify(callsFile)}, JSON.stringify(prev));
if (args[args.indexOf("--execute") + 1].endsWith("stop before init")) process.kill(process.pid, "SIGTERM");
const isContinue = args[0] === "threads" && args[1] === "continue";
const sid = isContinue ? args[2] : "T-amp-thread-1";
console.log(JSON.stringify({ type: "system", subtype: "init", session_id: sid }));
console.log(JSON.stringify({ type: "assistant", message: { content: [
  { type: "thinking", thinking: "analyzing" },
  { type: "text", text: isContinue ? "continued:" + sid : "first-turn" },
] } }));
console.log(JSON.stringify({ type: "result", subtype: "success", session_id: sid, result: isContinue ? "continued:" + sid : "first-turn" }));
`,
    { mode: 0o755 },
  );
  await chmod(fakeBin, 0o755);

  const adapter = createAmpCliAdapter();
  const probed = await adapter.probe(fakeBin);
  assert.equal(probed.available, true);
  assert.equal(probed.version, "0.0.1796702438-g53683a");

  const loc = await adapter.resolveLocation({ installation: probed, identityProfileDir: join(root, "profile-a") });
  const session = await adapter.openSession({
    entryPath: fakeBin,
    cwd: root,
    action: "new",
    environment: loc.environment,
    mcpServers: [{ name: "hikoo-group-chat", transport: "stdio", command: "node", args: ["mcp.js"] }],
  });

  const deltas: string[] = [];
  const off = session.onEvent((ev) => {
    if (ev.type === "text-delta") deltas.push(ev.delta);
  });
  t.after(off);

  assert.equal(await session.fileSize?.(), 0);
  const turn1 = await session.send("hello amp");
  assert.equal(turn1.complete, true);
  assert.equal(turn1.nativeSessionId, "T-amp-thread-1");
  assert.equal(turn1.text, "first-turn");
  assert.equal(await session.fileSize?.(), Buffer.byteLength("hello ampfirst-turn"));

  const turn2 = await session.send("follow up");
  assert.equal(turn2.complete, true);
  assert.equal(turn2.text, "continued:T-amp-thread-1");
  assert.equal(await session.fileSize?.(), Buffer.byteLength("hello ampfirst-turnfollow upcontinued:T-amp-thread-1"));

  const hist = await session.history!();
  assert.equal(hist.messages.length, 4);
  await session.close();
  assert.equal(await session.fileSize?.(), null);

  const calls = JSON.parse(await readFile(callsFile, "utf8")) as string[][];
  assert.equal(calls.length, 2);
  assert.ok(calls[0].includes("--mcp-config"));
  assert.equal(calls[1][0], "threads");
  assert.equal(calls[1][1], "continue");
  assert.equal(calls[1][2], "T-amp-thread-1");

  const retry = await adapter.openSession({ entryPath: fakeBin, cwd: root, action: "new", systemPrompt: "policy", environment: loc.environment });
  try {
    assert.equal((await retry.send("stop before init")).complete, false);
    await retry.send("again");
    await retry.send("next");
    const attempts = (JSON.parse(await readFile(callsFile, "utf8")) as string[][]).slice(2);
    assert.deepEqual(attempts.map(args => args[args.indexOf("--execute") + 1]),
      ["policy\n\nstop before init", "policy\n\nagain", "next"]);
  } finally { await retry.close(); }
});
