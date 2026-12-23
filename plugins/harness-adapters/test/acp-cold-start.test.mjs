import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { JsonRpcPeer } from "../dsh/node_modules/@hikoo-core/ai-tide-core/dist/index.js";

const adapters = {
  "antigravity-cli": "AntigravityCli", "auggie-cli": "AuggieCli", "cline-cli": "ClineCli",
  codebuddy: "Codebuddy", "codebuddy-cn": "Codebuddy", "copilot-cli": "CopilotCli",
  "cursor-cli": "CursorCli", "droid-cli": "DroidCli", dsh: "Dsh", "gemini-cli": "GeminiCli",
  "goose-cli": "GooseCli", "grok-cli": "Grok", "kiro-cli": "KiroCli", kimi: "Kimi",
  "minimax-code": "MiniMaxCode", opencode: "OpenCode", "openhands-cli": "OpenHandsCli",
  qoder: "Qoder", "qoder-cn": "QoderCn", "qwen-code": "QwenCode", trae: "Trae",
  "trae-cn": "Trae", "vibe-cli": "VibeCli",
};
const coreUrl = new URL("../dsh/node_modules/@hikoo-core/ai-tide-core/dist/index.js", import.meta.url).href;
const contractsUrl = new URL("../dsh/node_modules/@hikoo-core/ai-law-contracts/dist/index.js", import.meta.url).href;
const fixtureUrl = new URL("./acp.mjs", import.meta.url).href;
const sessionId = "ses_fixture";

async function createAdapter(name) {
  const module = await import(`../${name}/dist/index.js`);
  return module[`create${adapters[name]}Adapter`]();
}

async function launchFixture(t, scenario, withSkill = false) {
  const cwd = await mkdtemp(join(tmpdir(), "market-acp-cold-start-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const entryPath = join(cwd, "fixture-cli");
  const log = join(cwd, "attempts.jsonl");
  const skill = { name: "startup-test", dirPath: join(cwd, "skill") };
  if (withSkill) {
    await mkdir(skill.dirPath);
    await writeFile(join(skill.dirPath, "SKILL.md"), "---\nname: startup-test\ndescription: Fixture\n---\n");
  }
  await writeFile(entryPath, `#!${process.execPath}
  (async () => {
    const { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, unlinkSync } = require("node:fs");
    const { join } = require("node:path");
    const { serveAcp } = await import(${JSON.stringify(fixtureUrl)});
    const { failedPrecondition, notSupported } = await import(${JSON.stringify(contractsUrl)});
    const { peer, on } = await serveAcp(${JSON.stringify(coreUrl)}, { version: "2.3.2" });
    const log = ${JSON.stringify(log)};
    const scenario = ${JSON.stringify(scenario)};
    const previous = existsSync(log) ? JSON.parse(readFileSync(log, "utf8").trim().split("\\n").at(-1)) : undefined;
    const flag = name => process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined;
    const mounted = join(process.env.HOME, ".agents", "skills", "startup-test");
    const resource = flag("--patch") ?? flag("--skills-dir") ?? (existsSync(mounted) ? realpathSync(mounted) : undefined);
    let previousAlive = false;
    if (previous) {
      try { process.kill(previous.pid, 0); previousAlive = true; }
      catch (error) { if (error.code !== "ESRCH") throw error; }
    }
    appendFileSync(log, JSON.stringify({ pid: process.pid, cwd: process.cwd(), resource, previousAlive,
      previousResourcePresent: Boolean(previous?.resource && existsSync(previous.resource)) }) + "\\n");
    const response = { sessionId: ${JSON.stringify(sessionId)}, configOptions: [] };
    const hang = () => {
      console.error("SQLITE_BUSY fixture-private-marker");
      return new Promise(() => {});
    };
    if (scenario === "initialize-timeout") peer.onRequest("initialize", hang);
    on("load", () => { throw notSupported("Fixture uses resume."); });
    on("resume", () => scenario === "resume-timeout" ? hang() : response);
    on("new", () => {
      if (scenario === "auth-error") throw failedPrecondition("Fixture needs login.");
      if (scenario === "observed-session" && !previous) {
        peer.notify("session/update", { sessionId: response.sessionId,
          update: { sessionUpdate: "available_commands_update", availableCommands: [] } });
        return hang();
      }
      if (scenario === "cleanup-error" && !previous) {
        unlinkSync(resource);
        mkdirSync(resource);
      }
      return scenario === "always-timeout" || (!previous && ["first-timeout", "cleanup-error"].includes(scenario))
        ? hang() : response;
    });
  })().catch(error => { console.error(error); process.exitCode = 1; });
  `, { mode: 0o755 });
  return {
    options: { entryPath, cwd, action: "new", ...(withSkill && { skills: [skill] }), environment: {
      homeDir: join(cwd, "home"), configDir: join(cwd, "config"), dataDir: join(cwd, "data"), tempDir: join(cwd, "tmp"),
      env: { GOOSE_PATH_ROOT: join(cwd, "goose") },
    } },
    attempts: async () => (await readFile(log, "utf8")).trim().split("\n").map(line => JSON.parse(line)),
  };
}

// Record the adapter's selected RPC budgets while forcing just the hanging calls to expire quickly.
function recordCalls(t, timeoutMethod, timeoutCount = Infinity) {
  const calls = [];
  const originalCall = JsonRpcPeer.prototype.call;
  t.mock.method(JsonRpcPeer.prototype, "call", function (method, params, timeoutMs) {
    calls.push([method, timeoutMs]);
    const expire = method === timeoutMethod && timeoutCount-- > 0;
    return originalCall.call(this, method, params, expire ? 500 : timeoutMs);
  });
  return calls;
}

for (const name of Object.keys(adapters)) {
  test(`${name} retries a cold session/new with its own budget and a fresh process`, { timeout: 12_000 }, async t => {
    const withSkill = ["antigravity-cli", "dsh", "kimi"].includes(name);
    const { options, attempts } = await launchFixture(t, "first-timeout", withSkill);
    const calls = recordCalls(t, "session/new", 1);
    const session = await (await createAdapter(name)).openSession(options);
    try {
      assert.equal(session.nativeSessionId, sessionId);
      const launches = await attempts();
      assert.equal(launches.length, 2);
      const [first, second] = launches;
      assert.notEqual(first.pid, second.pid);
      assert.equal(second.previousAlive, false);
      assert.equal(first.cwd, await realpath(options.cwd));
      assert.equal(second.cwd, first.cwd);
      if (withSkill) {
        assert.ok(first.resource && second.resource);
        assert.notEqual(first.resource, second.resource);
        assert.equal(second.previousResourcePresent, false);
      }
      const budget = name === "antigravity-cli" ? 75_000 : 60_000;
      assert.deepEqual(calls.filter(([method]) => method === "session/new"), [["session/new", budget], ["session/new", budget]]);
      assert.equal(calls.filter(([method]) => method === "initialize").length, 2);
      if (name === "antigravity-cli") assert.deepEqual(calls[0], ["initialize", 20_000]);
    } finally {
      await session.close();
    }
  });
}

for (const name of ["antigravity-cli", "dsh", "kimi", "minimax-code", "opencode"]) {
  test(`${name} applies the caller's timeout to resume without restarting the process`, { timeout: 10_000 }, async t => {
    const { options, attempts } = await launchFixture(t, "resume-timeout");
    const calls = recordCalls(t, "session/resume");
    const timeoutMs = 3_000;
    const adapter = await createAdapter(name);
    await assert.rejects(adapter.openSession({ ...options, action: "resume", nativeSessionId: sessionId, timeoutMs }), error => {
      assert.equal(error.code, "TIMEOUT");
      assert.equal(error.details.code, "ACP_SESSION_OPEN_TIMEOUT");
      assert.equal(error.details.phase, "session-open");
      assert.equal(error.details.method, "session/resume");
      assert.equal(error.details.timeoutMs, timeoutMs);
      return true;
    });
    assert.equal((await attempts()).length, 1);
    const methods = ["antigravity-cli", "minimax-code"].includes(name) ? ["session/load", "session/resume"] : ["session/resume"];
    assert.deepEqual(calls.filter(([method]) => methods.includes(method)), methods.map(method => [method, timeoutMs]));
  });
}

test("DSh skips retry when the timed-out session/new has already emitted a session update", { timeout: 10_000 }, async t => {
  const { options, attempts } = await launchFixture(t, "observed-session");
  const calls = recordCalls(t, "session/new", 1);
  const adapter = await createAdapter("dsh");
  await assert.rejects(async () => {
    const session = await adapter.openSession(options);
    await session.close();
  }, error => {
    assert.equal(error.code, "TIMEOUT");
    assert.equal(error.details.code, "ACP_SESSION_OPEN_TIMEOUT");
    assert.equal(error.details.method, "session/new");
    assert.equal(error.details.sessionObserved, true);
    assert.equal(error.details.retryable, false);
    return true;
  });
  assert.deepEqual(calls.filter(([method]) => method === "session/new"), [["session/new", 60_000]]);
  assert.equal((await attempts()).length, 1);
});

test("DSh reports pre-stop diagnostics and skips retry after patch cleanup fails", { timeout: 10_000 }, async t => {
  const { options, attempts } = await launchFixture(t, "cleanup-error", true);
  recordCalls(t, "session/new");
  const mcpServers = [{ name: "fixture-mcp", transport: "stdio", command: process.execPath }];
  const adapter = await createAdapter("dsh");
  await assert.rejects(adapter.openSession({ ...options, mcpServers }), error => {
    assert.equal(error.code, "TIMEOUT");
    assert.equal(error.details.code, "ACP_SESSION_OPEN_TIMEOUT");
    assert.equal(error.details.method, "session/new");
    assert.equal(error.details.retryable, false);
    assert.deepEqual(error.details.mcpServers, ["fixture-mcp"]);
    assert.match(error.details.diagnostic, /database locked/);
    assert.doesNotMatch(error.details.diagnostic, /SIGTERM|fixture-private-marker/);
    return true;
  });
  assert.equal((await attempts()).length, 1);
});

for (const scenario of ["initialize-timeout", "auth-error", "always-timeout"]) {
  test(`OpenCode v2 bounds attempts for ${scenario}`, { timeout: 10_000 }, async t => {
    const { options, attempts } = await launchFixture(t, scenario);
    const method = scenario === "initialize-timeout" ? "initialize" : "session/new";
    recordCalls(t, method);
    const adapter = await createAdapter("opencode");
    await assert.rejects(adapter.openSession(options), error => {
      if (scenario === "auth-error") assert.equal(error.code, "FAILED_PRECONDITION");
      else {
        assert.equal(error.code, "TIMEOUT");
        assert.equal(error.details.method, method);
        assert.equal(error.details.code, scenario === "initialize-timeout" ? "ACP_INITIALIZE_TIMEOUT" : "ACP_SESSION_OPEN_TIMEOUT");
      }
      return true;
    });
    assert.equal((await attempts()).length, scenario === "always-timeout" ? 2 : 1);
  });
}
