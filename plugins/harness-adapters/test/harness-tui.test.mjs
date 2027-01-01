import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readFile, readdir, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { adapterInfoForPlatform } from "../agent-desktop-core/node_modules/@hikoo-core/ai-law-contracts/dist/index.js";
import { serveHarnessAdapter } from "../agent-desktop-core/node_modules/@hikoo-core/ai-tide-core/dist/adapter.js";

const adapters = new URL("../", import.meta.url);
const methods = ["adapter.tui.prepare", "adapter.tui.cleanup"];
const chase = { callerKind: "plugin", callerId: "vortex.chase" };
const sessionId = "12345678-abcd-4321-abcd-123456789abc";
const require = createRequire(new URL("../cli-tui-core/package.json", import.meta.url));
const { parse: parseToml } = require("smol-toml");
const { parse: parseYaml } = require("yaml");

async function fixture(t, name) {
  const root = await mkdtemp(join(tmpdir(), "market-tui-"));
  let instance;
  t.after(async () => {
    try { await instance?.dispose?.(); }
    finally { await rm(root, { recursive: true, force: true }); }
  });
  const module = new URL(name + "/dist/index.js", adapters);
  const { default: plugin, createAntigravityAdapter, createCodexAdapter } = await import(module);
  const manifest = JSON.parse(await readFile(new URL(name + "/plugin.json", adapters), "utf8"));
  const context = { pluginId: manifest.id, homeDir: root, dataDir: root, configDir: root, cacheDir: root,
    host: { emitEvent() {} }, logger: { debug() {}, info() {}, warn() {}, error() {} } };
  const localAdapter = createAntigravityAdapter?.({ homeDir: root, configDir: root }) ?? createCodexAdapter?.();
  instance = localAdapter ? serveHarnessAdapter(localAdapter, context) : await plugin.activate(context);

  const homeDir = join(root, "home"), configDir = join(root, "profile"), tempDir = join(root, "tmp");
  const entryPath = join(root, "bin", name);
  if (name === "zcode") {
    const builtin = join(root, "config", "provider", "zcode-builtin.json");
    await mkdir(dirname(builtin), { recursive: true });
    await writeFile(builtin, "{}");
  }
  const options = { cwd: root, entryPath, action: "new",
    environment: { homeDir, configDir, tempDir,
      env: { TMPDIR: tempDir, TMP: tempDir, TEMP: tempDir, ...(name === "goose-cli" && { GOOSE_PATH_ROOT: configDir }) } } };
  const prepare = async (values = {}, params = {}, caller = chase) => {
    if (name === "opencode" && !params.connection && !values.modelEndpoint) {
      await mkdir(dirname(entryPath), { recursive: true });
      await writeFile(entryPath, "#!/bin/sh\necho 1.19.5\n", { mode: 0o755 });
    }
    return instance.methods[methods[0]]({ options: { ...options, ...values }, ...params }, caller);
  };
  const cleanup = prepared => instance.methods[methods[1]]({ token: prepared.cleanupToken }, chase);
  return { root, options, manifest, plugin, instance, prepare, cleanup, configDir, tempDir };
}

const resumeArguments = {
  aider: ["--restore-chat-history"],
  "amp-cli": ["threads", "continue", sessionId],
  "antigravity-cli": ["--conversation", sessionId],
  "claude-code": ["--session-id", sessionId],
  "cline-cli": ["--id", sessionId],
  codebuddy: ["--resume", sessionId],
  "codebuddy-cn": ["--resume", sessionId],
  codex: ["resume", sessionId],
  "copilot-cli": ["--resume=" + sessionId],
  "cursor-cli": ["--resume", sessionId],
  "droid-cli": ["--resume", sessionId],
  "gemini-cli": ["--resume", sessionId],
  "goose-cli": ["--resume", "--session-id", sessionId],
  "grok-cli": ["--resume", sessionId],
  kimi: ["-S", sessionId],
  "kiro-cli": ["--resume-id", sessionId],
  "minimax-code": ["--session", sessionId],
  opencode: ["--session", sessionId],
  "openhands-cli": ["--resume", sessionId],
  "pi-cli": ["--session", sessionId],
  qoder: ["--resume", sessionId],
  "qoder-cn": ["--resume", sessionId],
  "qwen-code": ["--resume", sessionId],
  trae: ["--resume=" + sessionId],
  "trae-cn": ["--resume=" + sessionId],
  "vibe-cli": ["--resume", sessionId],
};

const flagArgument = (plan, name) => plan.args[plan.args.indexOf(name) + 1];
const mcpProfiles = {
  "amp-cli": env => [join(env.XDG_CONFIG_HOME, "amp", "settings.json"), ["amp.mcpServers"]],
  "antigravity-cli": env => [join(env.HOME, ".gemini", "config", "mcp_config.json")],
  "cline-cli": env => [env.CLINE_MCP_SETTINGS_PATH],
  "cursor-cli": env => [join(env.HOME, ".cursor", "mcp.json")],
  "droid-cli": env => [join(env.HOME, ".factory", "mcp.json")],
  "gemini-cli": env => [join(env.GEMINI_CLI_HOME, ".gemini", "settings.json")],
  "goose-cli": env => [join(env.GOOSE_PATH_ROOT, "config", "config.yaml"), ["extensions"], parseYaml],
  "grok-cli": env => [join(env.GROK_HOME, "config.toml"), ["mcp_servers"], parseToml],
  kimi: env => [join(env.KIMI_CODE_HOME, "mcp.json")],
  "kiro-cli": env => [join(env.KIRO_HOME, "settings", "mcp.json")],
  "openhands-cli": env => [join(env.OPENHANDS_PERSISTENCE_DIR, "mcp.json")],
  "qwen-code": env => [join(env.QWEN_HOME, "settings.json")],
  "vibe-cli": env => [join(env.VIBE_HOME, "config.toml"), ["mcp_servers"], parseToml],
  zcode: env => [join(env.ZCODE_STORAGE_DIR, "cli", "config.json"), ["mcp", "servers"]],
};
const mcpFlags = new Set(["auggie-cli", "claude-code", "codebuddy", "codebuddy-cn", "qoder", "qoder-cn"]);
const noIsolatedMcp = new Set(["minimax-code", "pi-cli", "trae", "trae-cn"]);
const stdioToken = "fixture-stdio-token", remoteToken = "fixture-remote-token", mcpUrl = "https://tools.test/mcp";
const mcpServers = [
  { name: "fixture-stdio", transport: "stdio", command: "fixture-mcp", args: ["fixture-child"], cwd: "tools", env: { TOKEN: stdioToken } },
  { name: "fixture-remote", transport: "streamable-http", url: mcpUrl, headers: { Authorization: "Bearer " + remoteToken } },
];

async function checkMcpPlan(name, prepared, cwd) {
  assert.equal(prepared.args.some(arg => arg.includes(stdioToken) || arg.includes(remoteToken)), false);
  if (name === "codex") {
    assert.ok(prepared.args.includes('mcp_servers.fixture-stdio.command="fixture-mcp"'));
    assert.ok(prepared.args.includes('mcp_servers.fixture-remote.url="https://tools.test/mcp"'));
    assert.equal(prepared.env.TOKEN, stdioToken);
    assert.equal(prepared.env.VORTEX_CODEX_MCP_0, remoteToken);
    return;
  }
  let file, servers;
  if (name === "opencode") {
    servers = JSON.parse(prepared.env.OPENCODE_CONFIG_CONTENT).mcp;
  } else {
    const [configFile, keys = ["mcpServers"], parse = JSON.parse] = mcpFlags.has(name)
      ? [flagArgument(prepared, "--mcp-config")]
      : name === "copilot-cli"
        ? [prepared.args.find(arg => arg.startsWith("--additional-mcp-config=@"))?.split("@")[1]]
        : mcpProfiles[name](prepared.env);
    file = configFile;
    assert.equal((await lstat(file)).mode & 0o777, 0o600);
    servers = keys.reduce((config, key) => config[key], parse(await readFile(file, "utf8")));
  }
  const named = Array.isArray(servers) ? Object.fromEntries(servers.map(server => [server.name, server])) : servers;
  const local = named["fixture-stdio"], remote = named["fixture-remote"];
  assert.equal((local.env ?? local.envs ?? local.environment).TOKEN, stdioToken);
  assert.ok([local.command, local.cmd, ...(local.args ?? [])].flat().includes("fixture-mcp"));
  assert.equal(remote.url ?? remote.httpUrl ?? remote.uri ?? remote.serverUrl, mcpUrl);
  assert.equal(remote.headers.Authorization, "Bearer " + remoteToken);
  if (name === "kimi") assert.equal(local.cwd, join(cwd, "tools"));
  return file;
}

test("Trae international offers native skills and interactive launch without opening the distribution gate", async t => {
  const f = await fixture(t, "trae");
  const { capabilities } = await f.instance.methods["adapter.info"]({}, chase);
  assert.equal(capabilities.detect, false);
  assert.equal(capabilities.launch, false);
  assert.deepEqual(await f.instance.methods["adapter.discover"]({}, chase), []);
  const probe = await f.instance.methods["adapter.probe"]({ entryPath: f.options.entryPath }, chase);
  assert.equal(probe.reason, "TRAE_INTERNATIONAL_DISTRIBUTION_UNVERIFIED");
  assert.equal(capabilities.skills, true);
  assert.equal(capabilities.skillInjection, "native-directory");
  assert.deepEqual(capabilities.supportedModelProtocols, ["openai-chat", "openai-responses", "anthropic-messages"]);
  assert.equal(capabilities.openTui, true);
  assert.equal(capabilities.tuiResume, true);
});

test("both Qoder manifests declare the host-only handover query", async t => {
  const method = "adapter.gateway.handoverActive";
  for (const name of ["qoder", "qoder-cn"]) {
    const f = await fixture(t, name);
    assert.ok(f.manifest.capabilities[0].methods.includes(method), name);
    assert.ok(f.plugin.manifest.capabilities[0].methods.includes(method), name);
    assert.throws(() => f.instance.methods[method]({}, chase), { code: "FORBIDDEN" });
    assert.equal(f.instance.methods[method]({}, { callerKind: "host", callerId: "host" }), false);
  }
});

test("fresh TUI identity prompts use the CLI's documented input and release only owned files", async t => {
  const systemPrompt = "Identity line 1\n身份说明";
  const files = {
    "minimax-code": p => flagArgument(p, "--append-system-prompt-file"), aider: p => flagArgument(p, "--read"),
    "auggie-cli": p => flagArgument(p, "--append-system-prompt"),
    "copilot-cli": p => join(p.env.COPILOT_CUSTOM_INSTRUCTIONS_DIRS.split(",").at(-1), "AGENTS.md"),
    kimi: p => join(p.env.KIMI_CODE_HOME, "AGENTS.md"), "droid-cli": p => join(p.env.HOME, ".factory", "AGENTS.md"),
    zcode: p => join(p.env.HOME, ".zcode", "AGENTS.md"), "goose-cli": p => join(p.env.GOOSE_PATH_ROOT, "config", ".goosehints"),
  };
  for (const name of [...Object.keys(files), "qoder", "qoder-cn", "grok-cli"]) {
    const f = await fixture(t, name);
    if (name === "grok-cli") {
      await mkdir(dirname(f.options.entryPath), { recursive: true });
      await writeFile(f.options.entryPath, `#!${process.execPath}\nconsole.log("--rules")\n`, { mode: 0o755 });
    }
    const plan = await f.prepare({ systemPrompt });
    const file = files[name]?.(plan);
    if (files[name]) {
      assert.ok(file, name);
      assert.equal(await readFile(file, "utf8"), systemPrompt, name);
      assert.equal((await lstat(file)).mode & 0o777, 0o600);
    } else assert.equal(flagArgument(plan, name === "grok-cli" ? "--rules" : "--append-system-prompt"), systemPrompt, name);
    if (plan.cleanupToken) await f.cleanup(plan);
    if (file) await assert.rejects(lstat(file), { code: "ENOENT" });
  }
  const f = await fixture(t, "kimi"), file = join(f.configDir, "AGENTS.md");
  await f.prepare({ systemPrompt, action: "resume", nativeSessionId: sessionId });
  await assert.rejects(lstat(file), { code: "ENOENT" });
  await writeFile(file, "original");
  const existing = await f.prepare({ systemPrompt });
  if (existing.cleanupToken) await f.cleanup(existing);
  assert.equal(await readFile(file, "utf8"), "original");
  const cursor = await fixture(t, "cursor-cli");
  assert.deepEqual((await cursor.prepare({ systemPrompt })).args, (await cursor.prepare()).args);
});

test("Droid identities sharing one account never publish a fixed prompt", async t => {
  const f = await fixture(t, "droid-cli"), file = join(f.configDir, ".factory", "AGENTS.md");
  const plans = [];
  for (const name of ["first", "second"]) {
    const { environment } = await f.instance.methods["adapter.location.resolve"]({
      harnessDir: join(f.root, name), identityProfileDir: f.configDir,
    }, chase);
    const plan = await f.prepare({ environment, systemPrompt: name });
    assert.equal(plan.env.HOME, f.configDir);
    plans.push(plan);
    await assert.rejects(lstat(file), { code: "ENOENT" });
  }
  for (const plan of plans) if (plan.cleanupToken) await f.cleanup(plan);
});

test("a failed fixed prompt write leaves the profile ready for retry", async t => {
  const f = await fixture(t, "kimi"), file = join(f.configDir, "AGENTS.md");
  const fs = require("node:fs/promises"), write = fs.writeFile;
  const failure = t.mock.method(fs, "writeFile", async (target, _data, options) => {
    await write(target, "partial", options);
    throw Object.assign(new Error("full"), { code: "ENOSPC" });
  });
  syncBuiltinESMExports();
  try { await assert.rejects(f.prepare({ systemPrompt: "complete" }), { code: "ENOSPC" }); }
  finally { failure.mock.restore(); syncBuiltinESMExports(); }
  await assert.rejects(lstat(file), { code: "ENOENT" });
  const retry = await f.prepare({ systemPrompt: "complete" });
  assert.equal(await readFile(file, "utf8"), "complete");
  await f.cleanup(retry);
});

const dirs = await readdir(adapters, { withFileTypes: true });
for (const { name } of dirs.filter(entry => entry.isDirectory())) {
  const manifestUrl = new URL(name + "/plugin.json", adapters);
  const manifest = await readFile(manifestUrl, "utf8").then(JSON.parse, error => {
    if (error.code !== "ENOENT") throw error;
  });
  if (manifest?.kind !== "harness-adapter") continue;
  test(name + " advertises only the launch capabilities its RPC exposes", async t => {
    const f = await fixture(t, name);
    const runtime = await f.instance.methods["adapter.info"]({}, chase);
    assert.deepEqual(adapterInfoForPlatform(runtime, process.platform).capabilities,
      adapterInfoForPlatform(manifest.adapterInfo, process.platform).capabilities);
    const supported = runtime.capabilities.openTui === true;
    for (const method of methods) {
      assert.equal(manifest.capabilities[0].methods.includes(method), supported, method);
      assert.equal(f.plugin.manifest.capabilities[0].methods.includes(method), supported, method);
      assert.equal(typeof f.instance.methods[method] === "function", supported, method);
    }
    if (!supported) return;
    const fresh = await f.prepare();
    assert.equal(fresh.command ?? f.options.entryPath, f.options.entryPath);
    assert.equal(fresh.cwd ?? f.options.cwd, f.options.cwd);
    assert.equal(fresh.env.TMPDIR, f.tempDir);
    assert.ok(fresh.env.HOME.startsWith(f.root + "/"), "the CLI should use the isolated home");
    assert.equal(fresh.mode, "resume");
    assert.equal(fresh.args.some(arg => ["acp", "--acp", "app-server", "--stdio", "--stream-json", "--execute"].includes(arg)), false);
    assert.equal(fresh.args.includes("rpc") && fresh.args.includes("--mode"), false);
    if (fresh.cleanupToken) await f.cleanup(fresh);
    const expected = resumeArguments[name];
    assert.equal(runtime.capabilities.tuiResume, Boolean(expected));
    if (expected) {
      const resumed = await f.prepare({ action: "resume", nativeSessionId: sessionId });
      assert.equal(resumed.nativeSessionId, sessionId);
      assert.ok(resumed.args.some((_, index) =>
        expected.every((arg, offset) => resumed.args[index + offset] === arg)), "native resume arguments missing");
      if (name === "aider")
        assert.equal(resumed.args[resumed.args.indexOf("--chat-history-file") + 1], join(f.options.environment.homeDir, ".aider", "hikoo-sessions", sessionId + ".md"));
      if (resumed.cleanupToken) await f.cleanup(resumed);
    }
  });
  if (manifest.adapterInfo.capabilities.openTui && (manifest.adapterInfo.capabilities.mcp || name === "pi-cli")) {
    test(name + " mounts the requested MCP servers or explicitly rejects isolated TUI MCP", async t => {
      const f = await fixture(t, name);
      if (noIsolatedMcp.has(name)) {
        const hostMcp = ["hikoo-group-chat", "hikoo-secretary", "hikoo-relay"]
          .map(name => ({ name, transport: "stdio", command: "fixture-host-mcp" }));
        const resume = { action: "resume", nativeSessionId: sessionId };
        for (const server of hostMcp) {
          if (name === "pi-cli") {
            await assert.rejects(f.prepare({ ...resume, mcpServers: [server] }),
              { code: "NOT_SUPPORTED", details: { code: "TUI_MCP_UNSUPPORTED" } });
            continue;
          }
          const prepared = await f.prepare({ ...resume, mcpServers: [server] });
          assert.equal(prepared.nativeSessionId, sessionId);
          if (prepared.cleanupToken) await f.cleanup(prepared);
        }
        for (const servers of [mcpServers, [...hostMcp, ...mcpServers]])
          await assert.rejects(f.prepare({ ...resume, mcpServers: servers }),
            { code: "NOT_SUPPORTED", details: { code: "TUI_MCP_UNSUPPORTED" } });
        return;
      }
      const unresolved = { ...mcpServers[0], env: { TOKEN: { $secretRef: "unresolved", issuerPluginId: "fixture" } } };
      await assert.rejects(f.prepare({ mcpServers: [unresolved] }), { code: "FAILED_PRECONDITION" });
      const prepared = await f.prepare({ mcpServers }, { sandboxTempRoot: f.tempDir });
      const file = await checkMcpPlan(name, prepared, f.root);
      if (file) assert.ok(prepared.cleanupToken);
      if (prepared.cleanupToken) {
        assert.deepEqual(await f.cleanup(prepared), { cleaned: true });
        assert.deepEqual(await f.cleanup(prepared), { cleaned: false });
      }
      if (name === "zcode") assert.equal(JSON.parse(await readFile(file, "utf8")).mcp, undefined);
      else if (file) await assert.rejects(lstat(file), { code: "ENOENT" });
    });
  }
}

test("Claude Code reuses its transcript ID and removes private TUI materials", async t => {
  const f = await fixture(t, "claude-code");
  const projects = join(f.configDir, "projects", "fixture-project"), skill = join(f.root, "fixture-skill");
  await mkdir(projects, { recursive: true });
  await mkdir(skill);
  await writeFile(join(projects, sessionId + ".jsonl"), "{}\n");
  const newLaunch = await f.prepare();
  assert.equal(newLaunch.args[newLaunch.args.indexOf("--session-id") + 1], newLaunch.nativeSessionId);
  assert.notEqual(newLaunch.nativeSessionId, sessionId);
  const modelEndpoint = { baseUrl: "https://gateway.test/v1", apiKey: "fixture-model-key" };
  const prepared = await f.prepare({
    action: "resume", nativeSessionId: sessionId, model: "fixture-model", reasoningEffort: "high",
    contextWindowTokens: 1_000_000,
    modelEndpoint, permissionMode: "edits", systemPrompt: "fixture instructions", extraDirs: ["extra"],
    skills: [{ name: "fixture", dirPath: skill }],
    mcpServers: [{ name: "fixture", transport: "stdio", command: "fixture-mcp", args: ["--test"], env: { TOKEN: "fixture-mcp-token" } }],
  }, { sandboxTempRoot: f.tempDir });
  const after = flag => prepared.args[prepared.args.indexOf(flag) + 1];
  assert.equal(after("--resume"), sessionId);
  assert.equal(after("--model"), "fixture-model");
  assert.equal(after("--effort"), "high");
  assert.equal(after("--permission-mode"), "acceptEdits");
  assert.equal(after("--add-dir"), join(f.root, "extra"));
  assert.equal(prepared.env.CLAUDE_CONFIG_DIR, f.configDir);
  assert.equal(prepared.env.CLAUDE_CODE_TMPDIR, f.tempDir);
  assert.equal(prepared.env.ANTHROPIC_BASE_URL, "https://gateway.test");
  assert.equal(prepared.env.ANTHROPIC_API_KEY, modelEndpoint.apiKey);
  assert.equal(prepared.env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST, "1");
  assert.equal(prepared.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, "1000000");
  assert.ok(prepared.args.includes("--settings"));
  const settings = after("--settings");
  assert.ok((await lstat(settings)).isFile());
  const mcpPath = after("--mcp-config");
  assert.equal(dirname(dirname(mcpPath)), f.tempDir);
  assert.equal((await lstat(mcpPath)).mode & 0o777, 0o600);
  assert.equal(JSON.parse(await readFile(mcpPath, "utf8")).mcpServers.fixture.env.TOKEN, "fixture-mcp-token");
  assert.equal(await readFile(after("--append-system-prompt-file"), "utf8"), "fixture instructions");
  assert.equal(await readlink(join(after("--plugin-dir"), "skills", "fixture")), skill);
  assert.deepEqual(await f.cleanup(prepared), { cleaned: true });
  await assert.rejects(lstat(settings), { code: "ENOENT" });
  assert.deepEqual(await f.cleanup(prepared), { cleaned: false });
  assert.deepEqual(await readdir(f.tempDir), []);
});

for (const name of ["gemini-cli", "antigravity-cli"]) {
  test(name + " applies the identity prompt in a new terminal and removes the launch file", async t => {
    const f = await fixture(t, name), systemPrompt = '回答 "OK"\nC:\\work';
    const plan = await f.prepare({ systemPrompt });
    const agent = plan.args.includes("--agent") && flagArgument(plan, "--agent");
    const settings = plan.env.GEMINI_CLI_SYSTEM_DEFAULTS_PATH;
    const file = name === "gemini-cli" ?
      settings && join(plan.env.GEMINI_CLI_HOME, ".gemini", JSON.parse(await readFile(settings, "utf8")).context.fileName[1]) :
      agent && join(plan.env.HOME, ".gemini", "config", "agents", agent, "agent.md");
    assert.ok(file);
    assert.ok((await readFile(file, "utf8")).endsWith(systemPrompt));
    await f.cleanup(plan);
    await assert.rejects(lstat(file), { code: "ENOENT" });
  });
}

test("new Codex and OpenCode 1.x terminals carry the identity prompt", async t => {
  const systemPrompt = '回答 "OK"\nC:\\work {env:EXAMPLE}';
  const codex = await (await fixture(t, "codex")).prepare({ systemPrompt });
  const override = codex.args.find(arg => arg.startsWith("developer_instructions="));
  const opencode = await (await fixture(t, "opencode")).prepare({ systemPrompt });
  const config = JSON.parse(opencode.env.OPENCODE_CONFIG_CONTENT ?? "{}");
  assert.doesNotMatch(opencode.env.OPENCODE_CONFIG_CONTENT ?? "", /\{env:EXAMPLE\}/);
  assert.deepEqual([override && parseToml(override).developer_instructions, config.agent?.[config.default_agent]?.prompt],
    [systemPrompt, systemPrompt]);
});

test("Codex TUI preserves CLI routing, approval, host MCP overrides and credential isolation", async t => {
  const f = await fixture(t, "codex");
  await mkdir(f.configDir, { recursive: true });
  await writeFile(join(f.configDir, "config.toml"), "# BEGIN HIKOO-SECRETARY\n");
  const modelEndpoint = { baseUrl: "https://gateway.test/v1", apiKey: "fixture-model-key" };
  const prepared = await f.prepare({
    action: "resume", nativeSessionId: sessionId, model: "fixture-model", reasoningEffort: "high",
    contextWindowTokens: 1_000_000,
    permissionMode: "read-only", modelEndpoint, extraDirs: ["more"],
    mcpServers: [
      { name: "hikoo-group-chat", transport: "stdio", command: "node", args: ["host-mcp.mjs"], env: { HOST_TOKEN: "fixture-host" } },
      { name: "remote.tool", transport: "streamable-http", url: "https://mcp.test", headers: { Authorization: "Bearer fixture-mcp" } },
    ],
  }, { outerWriteBoundary: true });
  const args = prepared.args;
  assert.deepEqual(args.slice(0, 4), ["resume", sessionId, "-C", f.root]);
  assert.ok(args.includes('sandbox_mode="danger-full-access"') && args.includes('approval_policy="never"'));
  assert.ok(args.includes('model_reasoning_effort="high"') && args.includes('model_provider="hikoo_gateway"'));
  assert.ok(args.includes("model_context_window=1000000") && args.includes("model_auto_compact_token_limit=900000"));
  assert.equal(args[args.indexOf("--add-dir") + 1], join(f.root, "more"));
  assert.ok(args.includes("mcp_servers.hikoo-secretary.enabled=false"));
  assert.ok(args.includes('mcp_servers.hikoo-group-chat.env_vars=["HOST_TOKEN"]'));
  assert.ok(args.some(arg => arg.includes('"remote.tool"') && arg.includes('bearer_token_env_var = "VORTEX_CODEX_MCP_0"')));
  assert.ok(args.includes('shell_environment_policy.exclude=["HOST_TOKEN","VORTEX_CODEX_MCP_0"]'));
  assert.equal(args.some(arg => arg.includes("fixture-mcp") || arg.includes("fixture-host")), false);
  assert.equal(prepared.env.HOST_TOKEN, "fixture-host");
  assert.equal(prepared.env.VORTEX_CODEX_MCP_0, "fixture-mcp");
  assert.equal(prepared.env.HIKOO_GATEWAY_API_KEY, modelEndpoint.apiKey);
  assert.equal(prepared.env.CODEX_HOME, f.configDir);
  assert.equal(prepared.env.CODEX_SQLITE_HOME, f.configDir);
  const restricted = await f.prepare({ permissionMode: "full-access", omitTools: true }, { outerWriteBoundary: true });
  assert.equal(restricted.args.some(arg => /^(sandbox_mode|approval_policy)=/.test(arg)), false);
  assert.equal(restricted.args.some(arg => /^(model_context_window|model_auto_compact_token_limit)=/.test(arg)), false);
});

test("Codex restores existing skills after equivalent launches and rejects conflicting material", async t => {
  const f = await fixture(t, "codex");
  const native = join(f.root, "native"), frozen = join(f.root, "frozen"), other = join(f.root, "other");
  const skills = join(f.configDir, "skills"), link = join(skills, "fixture");
  for (const dir of [native, frozen, other, skills]) await mkdir(dir, { recursive: true });
  for (const dir of [native, frozen, other])
    await writeFile(join(dir, "SKILL.md"), "# Fixture\n" + (dir === other ? "different" : "same"));
  await symlink(native, link);
  const launch = dirPath => f.prepare({ skills: [{ name: "fixture", dirPath }] });
  const [one, two] = await Promise.all([launch(frozen), launch(frozen)]);
  assert.equal(await readlink(link), frozen);
  await assert.rejects(launch(other), { code: "CONFLICT", details: { code: "SKILL_MOUNT_CONFLICT", skill: "fixture" } });
  await f.cleanup(one);
  assert.equal(await readlink(link), frozen);
  await f.cleanup(two);
  assert.equal(await readlink(link), native);
});

test("OpenCode attaches to the live server and builds its isolated local resume config", async t => {
  const f = await fixture(t, "opencode");
  const connection = { url: "http://127.0.0.1:4321", env: { OPENCODE_SERVER_PASSWORD: "fixture-live-key" } };
  const attached = await f.prepare({ nativeSessionId: sessionId }, { connection });
  assert.deepEqual(attached.args, ["attach", connection.url, "--session", sessionId, "--dir", f.root]);
  assert.equal(attached.mode, "attach");
  assert.equal(attached.env.OPENCODE_SERVER_PASSWORD, "fixture-live-key");
  await assert.rejects(f.prepare({}, { connection }), { code: "FAILED_PRECONDITION" });
  const endpoint = { baseUrl: "https://gateway.test/v1", apiKey: "fixture-key", protocol: "openai-responses" };
  const dataDir = join(f.root, "data");
  await mkdir(dirname(f.options.entryPath));
  await writeFile(f.options.entryPath, "#!/bin/sh\nprintf '1.19.5\\n'\n", { mode: 0o755 });
  const resumed = await f.prepare({
    action: "resume", nativeSessionId: sessionId, model: "example", modelEndpoint: endpoint,
    environment: { ...f.options.environment, dataDir },
    skills: [{ name: "fixture", dirPath: f.root }],
    mcpServers: [{ name: "fixture", transport: "stdio", command: "fixture-mcp", cwd: "tools" }],
  });
  assert.deepEqual(resumed.args, ["--session", sessionId]);
  assert.equal(resumed.env.XDG_DATA_HOME, dataDir);
  assert.equal(resumed.env.VORTEX_OPENCODE_MODEL_KEY, endpoint.apiKey);
  const config = JSON.parse(resumed.env.OPENCODE_CONFIG_CONTENT);
  assert.equal(config.model, "vortex-gateway/example");
  assert.equal(config.provider["vortex-gateway"].options.baseURL, endpoint.baseUrl);
  assert.deepEqual(config.skills.paths, [f.root]);
  assert.deepEqual(config.mcp.fixture.command, [process.execPath, fileURLToPath(new URL("opencode/dist/mcp-stdio.js", adapters)),
    join(f.root, "tools"), "[]", "fixture-mcp"]);
});

test("legacy transport entries are rejected without changing the executable", async t => {
  for (const [adapter, entry, code] of [
    ["vibe-cli", "vibe-acp", "FAILED_PRECONDITION"],
    ["kimi", "kimi-daimon", "NOT_SUPPORTED"],
    ["zcode", "zcode.cjs", "FAILED_PRECONDITION"],
  ]) {
    const f = await fixture(t, adapter);
    const target = join(f.root, entry);
    const alias = join(f.root, adapter);
    await writeFile(target, "");
    await symlink(target, alias);
    await assert.rejects(f.prepare({ entryPath: target }), { code });
    await assert.rejects(f.prepare({ entryPath: alias }), { code });
  }
});

test("ZCode selects the native TUI model in its launch profile and preserves the previous selection", async t => {
  const f = await fixture(t, "zcode"), storage = join(f.configDir, ".zcode");
  const legacy = join(storage, "cli", "config.json"), personal = join(storage, "v2", "provider_config.json");
  await mkdir(dirname(legacy), { recursive: true });
  await mkdir(dirname(personal), { recursive: true });
  const previous = { model: { main: "native/old" }, provider: { native: { models: { old: {}, next: {} } } } };
  const catalog = { schemaVersion: 1, config: { defaultModelSelection: { providerId: "native", modelId: "old" } } };
  await writeFile(legacy, JSON.stringify(previous));
  await writeFile(personal, JSON.stringify(catalog));
  const plan = await f.prepare({ model: "native/next" });
  const launchModelFile = plan.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE;
  assert.deepEqual(JSON.parse(await readFile(launchModelFile, "utf8")).config.defaultModelSelection,
    { providerId: "native", modelId: "next" });
  assert.equal(JSON.parse(await readFile(legacy, "utf8")).model.main, "native/next");
  await f.cleanup(plan);
  await assert.rejects(lstat(launchModelFile), { code: "ENOENT" });
  assert.deepEqual(JSON.parse(await readFile(legacy, "utf8")), previous);
  assert.deepEqual(JSON.parse(await readFile(personal, "utf8")), catalog);
});

for (const name of ["kimi", "zcode"]) test(name + " TUI selects the gateway alias before its upstream name", async t => {
  const f = await fixture(t, name);
  const modelEndpoint = { baseUrl: "https://gateway.test/v1", apiKey: "fixture", protocol: "openai-chat",
    defaultModelId: "fast", selectedModelId: "pro", models: [{ id: "fast" }, { id: "pro", requestModel: "pro-v2" }] };
  const plan = await f.prepare({ model: "pro-v2", modelEndpoint, environment: { ...f.options.environment, homeDir: f.configDir } });
  try {
    const main = name === "kimi" ? flagArgument(plan, "-m")
      : JSON.parse(await readFile(join(plan.env.ZCODE_STORAGE_DIR, "cli", "config.json"), "utf8")).model.main;
    assert.equal(main, "hikoo-gateway/pro");
  } finally { await f.cleanup(plan); }
});

test("W16-M06 CodeBuddy TUI resolves token limits from the selected alias of a shared request model", async t => {
  const f = await fixture(t, "codebuddy");
  const modelEndpoint = { baseUrl: "https://gateway.test/v1", apiKey: "fixture", selectedModelId: "alias", models: [
    { id: "other", requestModel: "request-model", contextLength: 32_000 },
    { id: "alias", requestModel: "request-model", contextLength: 256_000, maxOutputTokens: 24_000 },
  ] };
  const prepared = await f.prepare({ model: "request-model", modelEndpoint });
  try {
    const [model] = JSON.parse(await readFile(join(prepared.env.CODEBUDDY_CONFIG_DIR, "models.json"), "utf8")).models;
    assert.deepEqual([model.id, model.maxInputTokens, model.maxOutputTokens], ["request-model", 256_000, 24_000]);
  } finally { await f.cleanup(prepared); }
});

test("W16-M08 Grok TUI honors explicit permissions and rejects unsupported CLI flags", async t => {
  const f = await fixture(t, "grok-cli"), { entryPath } = f.options;
  assert.deepEqual((await f.prepare({ permissionMode: "inherit" })).args, []);
  await mkdir(dirname(entryPath), { recursive: true });
  const help = flags => writeFile(entryPath, `#!${process.execPath}\nconsole.log("${flags}");\n`, { mode: 0o755 });
  await help("--resume");
  await assert.rejects(f.prepare({ permissionMode: "read-only" }), { code: "FAILED_PRECONDITION" });
  await help("--permission-mode --sandbox --always-approve");
  const read = await f.prepare({ permissionMode: "read-only", nativeSessionId: sessionId });
  assert.deepEqual(read.args, ["--resume", sessionId, "--permission-mode", "dontAsk", "--sandbox", "read-only"]);
  assert.deepEqual((await f.prepare({ permissionMode: "full-access" })).args, ["--always-approve"]);
});

test("TUI gateway profiles carry the selected model and release launch-owned credentials", async t => {
  const endpoint = { baseUrl: "https://gateway.test/v1", apiKey: "fixture-gateway-secret", protocol: "openai-chat",
    models: [{ id: "fixture-model", contextLength: 256_000, maxOutputTokens: 16_384 }] };
  for (const [name, directoryKey, path, key] of [
    ["codebuddy", "CODEBUDDY_CONFIG_DIR", "models.json", "HIKOO_CODEBUDDY_GATEWAY_KEY"],
    ["codebuddy-cn", "CODEBUDDY_CONFIG_DIR", "models.json", "HIKOO_CODEBUDDY_GATEWAY_KEY"],
    ["droid-cli", "HOME", ".factory/settings.json", "HIKOO_DROID_GATEWAY_KEY"],
    ["minimax-code", "MINIMAX_DATA_DIR", "config.yaml"],
    ["pi-cli", "PI_CODING_AGENT_DIR", "models.json", "HIKOO_PI_GATEWAY_KEY"],
    ["vibe-cli", "VIBE_HOME", "config.toml", "HIKOO_VIBE_GATEWAY_KEY"],
  ]) {
    const f = await fixture(t, name);
    const prepared = await f.prepare({ model: "fixture-model", modelEndpoint: endpoint });
    assert.equal(prepared.args.some(arg => arg.includes(endpoint.apiKey)), false, name);
    const file = join(prepared.env[directoryKey], path);
    const source = await readFile(file, "utf8");
    assert.ok(source.includes("fixture-model") && source.includes(endpoint.baseUrl), name);
    if (key === "HIKOO_CODEBUDDY_GATEWAY_KEY") {
      const [model] = JSON.parse(source).models;
      assert.deepEqual([model.maxInputTokens, model.maxOutputTokens], [256_000, 16_384], name);
    }
    if (key) {
      assert.equal(prepared.env[key], endpoint.apiKey, name);
      assert.equal(source.includes(endpoint.apiKey), false, name);
    } else {
      assert.equal((await lstat(file)).mode & 0o777, 0o600, name);
    }
    await f.cleanup(prepared);
    await assert.rejects(lstat(file), { code: "ENOENT" });
  }
});
