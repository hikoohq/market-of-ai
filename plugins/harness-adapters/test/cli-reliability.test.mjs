import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createAiderAdapter } from "../aider/dist/index.js";
import { createAmpCliAdapter } from "../amp-cli/dist/index.js";
import { ClaudeCodeAdapter } from "../claude-code/dist/index.js";
import { CodexAdapter } from "../codex/dist/index.js";
import { createCopilotCliAdapter } from "../copilot-cli/dist/index.js";
import { createGeminiCliAdapter } from "../gemini-cli/dist/index.js";
import { createPiCliAdapter } from "../pi-cli/dist/index.js";
import { mergeHarnessCapabilities } from "../codex/node_modules/@hikoo-core/ai-law-contracts/dist/index.js";

async function temporary(t) {
  const dir = await mkdtemp(join(tmpdir(), "hikoo-cli-reliability-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

for (const [createAdapter, slug, key] of [
  [createAiderAdapter, "aider", "OPENAI_API_KEY"],
  [createCopilotCliAdapter, "copilot", "GH_TOKEN"],
  [createGeminiCliAdapter, "gemini", "GEMINI_API_KEY"],
]) {
  test(`${slug} preserves native login when no local credentials were found`, async t => {
    const root = await temporary(t);
    const vars = { HOME: root, USERPROFILE: root, COPILOT_HOME: join(root, ".copilot"), GEMINI_CLI_HOME: root };
    const previous = Object.fromEntries(Object.keys(vars).map(name => [name, process.env[name]]));
    Object.assign(process.env, vars);
    t.after(() => {
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    });
    const adapter = createAdapter();
    const installation = { targetId: adapter.targetId, kind: "cli", entryPath: join(root, slug), available: true, version: null };
    const harnessDir = join(root, "member");
    const native = await adapter.resolveLocation({ installation, harnessDir });
    assert.deepEqual(await adapter.loginStatus({ installation, environment: native.environment }), { state: "unknown" });
    assert.equal(native.environment.configDir, join(root, "." + slug));
    assert.deepEqual(await adapter.loginStatus({ installation, environment: { ...native.environment,
      env: { ...native.environment.env, [key]: "fixture-token" } } }), { state: "logged-in" });
    for (const location of [{ identityProfileDir: join(root, "account") }, { harnessDir, isolatedConfig: true }]) {
      const isolated = await adapter.resolveLocation({ installation, ...location });
      assert.deepEqual(await adapter.loginStatus({ installation, environment: isolated.environment }),
        { state: slug === "aider" ? "unknown" : "logged-out" });
    }
  });
}

const posixFixture = { skip: process.platform === "win32" && "executable script fixture requires POSIX" };

test("a slow version probe leaves the CLI selectable and rejects foreign version output", posixFixture, async t => {
  const dir = await temporary(t);
  const slow = join(dir, "slow-aider"), foreign = join(dir, "foreign");
  await writeFile(slow, "#!" + process.execPath + "\nsetTimeout(() => {}, 30000);\n", { mode: 0o755 });
  await writeFile(foreign, '#!' + process.execPath + '\nconsole.log("Claude Code 0.85.2");\n', { mode: 0o755 });
  const adapter = createAiderAdapter();
  const adapters = [new ClaudeCodeAdapter(), new CodexAdapter({ hasDesktopApp: async () => false })];
  const [delayed, rejected, ...installations] = await Promise.all([
    adapter.probe(slow), adapter.probe(foreign), ...adapters.map(candidate => candidate.probe(slow)),
  ]);
  assert.deepEqual([rejected.available, rejected.version, rejected.reason], [false, null, "VERSION_NOT_RECOGNIZED"]);
  assert.deepEqual([delayed.available, delayed.version], [true, null]);
  const effective = adapters.map((candidate, index) => {
    const installation = installations[index];
    const { openTui, tuiResume, identityLogin, supportedModelProtocols } = mergeHarnessCapabilities(candidate.capabilities, installation.capabilities);
    assert.deepEqual([installation.available, installation.version], [true, null], candidate.targetId);
    return [candidate.targetId, openTui, tuiResume, identityLogin, supportedModelProtocols];
  });
  assert.deepEqual(effective, adapters.map(candidate =>
    [candidate.targetId, true, true, true, candidate.capabilities.supportedModelProtocols]));
});

test("CLI discovery shares version probes until the executable changes", posixFixture, async t => {
  const dir = await temporary(t);
  const entryPath = join(dir, "aider"), versions = join(dir, "probes.txt");
  const install = version => writeFile(entryPath, `#!${process.execPath}
if (process.argv[2] === "--version") {
  require("node:fs").appendFileSync(${JSON.stringify(versions)}, ${JSON.stringify(version + "\n")});
  console.log(${JSON.stringify("aider " + version)});
} else {
  console.log("usage: aider\\n  --message\\n  --yes-always");
}
`, { mode: 0o755 });
  await install("0.85.2");
  const first = createAiderAdapter(), second = createAiderAdapter();
  const results = await Promise.all([first.probe(entryPath), second.probe(entryPath)]);
  assert.deepEqual(results.map(row => [row.available, row.version]), [[true, "0.85.2"], [true, "0.85.2"]]);
  assert.equal(await readFile(versions, "utf8"), "0.85.2\n");
  await install("0.85.23");
  assert.equal((await first.probe(entryPath)).version, "0.85.23");
  assert.equal(await readFile(versions, "utf8"), "0.85.2\n0.85.23\n");
});

async function sandboxFixture(dir) {
  const wrapper = join(dir, "sandbox-wrapper"), entered = join(dir, "wrapper.jsonl");
  await writeFile(wrapper, `#!${process.execPath}
const { appendFileSync } = require("node:fs");
const { spawnSync } = require("node:child_process");
appendFileSync(${JSON.stringify(entered)}, JSON.stringify(process.argv[2]) + "\\n");
const child = spawnSync(process.argv[2], process.argv.slice(3), { stdio: "inherit" });
process.exit(child.status ?? 1);
`, { mode: 0o755 });
  return {
    env: { HIKOO_SANDBOX_EXEC: wrapper, HIKOO_SANDBOX_TMP_ROOT: dir },
    async wrapped() { return (await readFile(entered, "utf8")).trim().split("\n").map(line => JSON.parse(line)); },
  };
}

test("Aider and Amp launch real turns through the sandbox prefix with internal variables removed", posixFixture, async t => {
  const dir = await temporary(t);
  const sandbox = await sandboxFixture(dir);
  for (const [adapter, slug] of [[createAiderAdapter(), "aider"], [createAmpCliAdapter(), "amp"]]) {
    const entryPath = join(dir, slug), record = join(dir, slug + ".json");
    await writeFile(entryPath, `#!${process.execPath}
require("node:fs").writeFileSync(${JSON.stringify(record)}, JSON.stringify({
  args: process.argv.slice(2),
  internal: Object.keys(process.env).filter(key => key.startsWith("HIKOO_SANDBOX_")),
}));
`, { mode: 0o755 });
    const session = await adapter.openSession({ entryPath, cwd: dir, action: "new", environment: {
      homeDir: dir, configDir: dir, dataDir: dir,
      env: sandbox.env,
    } });
    try {
      await session.send("fixture");
      const { args, internal } = JSON.parse(await readFile(record, "utf8"));
      assert.deepEqual(internal, []);
      assert.ok(args.includes("fixture"));
    } finally {
      await session.close();
    }
    assert.equal((await sandbox.wrapped()).at(-1), entryPath);
  }
});

test("Copilot ACP and Pi RPC negotiate their real stdio handshake through the sandbox prefix", posixFixture, async t => {
  const dir = await temporary(t);
  const sandbox = await sandboxFixture(dir);
  for (const [adapter, slug] of [[createCopilotCliAdapter(), "copilot"], [createPiCliAdapter(), "pi"]]) {
    const entryPath = join(dir, slug), record = join(dir, slug + ".json");
    await writeFile(entryPath, `#!${process.execPath}
require("node:fs").writeFileSync(${JSON.stringify(record)},
  JSON.stringify(Object.keys(process.env).filter(key => key.startsWith("HIKOO_SANDBOX_"))));
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, type } = JSON.parse(line);
  if (method) {
    const result = method === "initialize" ? { protocolVersion: 1 } : { sessionId: "fixture" };
    console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
    return;
  }
  const data = type === "get_state" ? { sessionId: "fixture" } : { commands: [] };
  console.log(JSON.stringify({ id, type: "response", command: type, success: true, data }));
});
`, { mode: 0o755 });
    const session = await adapter.openSession({ entryPath, cwd: dir, action: "new",
      environment: { homeDir: dir, configDir: dir, dataDir: dir, env: sandbox.env } });
    try {
      assert.equal((await session.status()).nativeSessionId, "fixture");
      assert.deepEqual(JSON.parse(await readFile(record, "utf8")), []);
      assert.equal((await sandbox.wrapped()).at(-1), entryPath);
    } finally {
      await session.close();
    }
  }
});
