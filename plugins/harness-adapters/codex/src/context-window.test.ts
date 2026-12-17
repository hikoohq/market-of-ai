import { strict as assert } from "node:assert";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { CodexAdapter } from "./index.js";
import { parseCodexConfigContextWindow } from "./native.js";
import { appServer, temporary } from "./test/fixture.js";

function useNativeHome(t: TestContext, home: string) {
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previous;
  });
}

test("Codex reads root context windows through TOML comments and strings", () => {
  assert.equal(parseCodexConfigContextWindow("model_context_window = 200000"), 200_000);
  assert.equal(parseCodexConfigContextWindow("'model_context_window' = 128_000 # tokens"), 128_000);
  const contents = [
    '\uFEFF# model_context_window = 1 """',
    'instructions = """',
    '[profiles.example]',
    'model_context_window = 2',
    'escaped \\"""',
    'model_context_window = 3',
    '"""',
    "template = '''",
    '[[mcp_servers.example]]',
    'model_context_window = 4',
    "'''",
    'label = "text with # and [brackets]"',
    ' "model_context_window" = +1_000_000 # tokens',
  ].join("\r\n");
  assert.equal(parseCodexConfigContextWindow(contents), 1_000_000);
});

test("Codex skips non-positive, non-integer and nested context window settings", () => {
  for (const value of ["0", "-1", "12.5", '"512"', "9_007_199_254_740_992", "123 extra", "1__000"]) {
    assert.equal(parseCodexConfigContextWindow(`model_context_window = ${value}`), undefined, value);
  }
  for (const heading of ["[profiles.example]", "[[mcp_servers.example]]"]) {
    assert.equal(parseCodexConfigContextWindow(`${heading} # nested\nmodel_context_window = 512`), undefined);
  }
});

test("Codex model listing uses the effective home for config and the app-server", async t => {
  const root = await temporary(t);
  const [nativeDir, configDir, homeDir, envCodexHome, envHome] = ["native", "config", "home", "env-codex", "env-home"]
    .map(name => join(root, name));
  useNativeHome(t, nativeDir);
  const configs = [[configDir, 500], [homeDir, 400], [envCodexHome, 300], [join(envHome, ".codex"), 200], [nativeDir, 100]] as const;
  for (const [directory, tokens] of configs) {
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "config.toml"), `model_context_window = ${tokens}\n`);
  }
  await writeFile(join(configDir, "models_cache.json"), JSON.stringify({ models: [{ slug: "fixture", context_window: 800 }] }));
  const entryPath = await appServer(root, `
read(msg => {
  if (msg.method === "model/list") reply(msg, { data: [{ model: "fixture", displayName: process.env.CODEX_HOME, contextWindow: 900 }] });
});`);
  const env = { CODEX_HOME: envCodexHome, HOME: envHome };
  const adapter = new CodexAdapter();
  const installation = { entryPath, targetId: "codex-cli", kind: "cli", available: true, displayName: "Fixture", version: null } as const;
  const isolated = await adapter.resolveLocation({ installation, harnessDir: configDir, isolatedConfig: true });
  for (const [environment, [directory, tokens]] of [
    [{ configDir, homeDir, env }, configs[0]],
    [{ homeDir, env }, configs[1]],
    [{ env }, configs[2]],
    [{ env: { HOME: envHome } }, configs[3]],
    [undefined, configs[4]],
    [isolated.environment, configs[0]],
  ] as const) {
    const { models } = await adapter.listModels({ entryPath, environment });
    assert.deepEqual(models.map(model => [model.label, model.contextWindowTokens]), [[directory, tokens]]);
  }
});

test("Codex backfills missing protocol windows from refreshed local and native caches", async t => {
  const configDir = await temporary(t), nativeDir = await temporary(t);
  useNativeHome(t, nativeDir);
  await writeFile(join(configDir, "config.toml"), 'model_context_window = "999"\n[profiles.fixture]\nmodel_context_window = 999\n');
  await writeFile(join(nativeDir, "config.toml"), "model_context_window = 999\n");
  await writeFile(join(configDir, "models_cache.json"), JSON.stringify({ models: [{ slug: "local", context_window: 999 }] }));
  const nativeCache = join(nativeDir, "models_cache.json");
  await writeFile(nativeCache, JSON.stringify({ models: [
    { model: "native", context_window: 800 },
    { slug: "cache-id", context_window: 999 },
    { slug: "missing", context_window: -1 },
  ] }));
  const entryPath = await appServer(configDir, `
const { join } = require("node:path");
read(msg => {
  if (msg.method !== "model/list") return;
  if (!msg.params.cursor) return reply(msg, { nextCursor: "second", data: [
    { model: "camel", contextWindow: 100, context_window: 999, modelContextWindow: 999 },
    { model: "snake", contextWindow: "999", context_window: 200, modelContextWindow: 999 },
    { id: "model-camel", contextWindow: 0, context_window: 12.5, modelContextWindow: 300 },
    { model: "local" },
  ] });
  fs.writeFileSync(join(process.env.CODEX_HOME, "models_cache.json"), JSON.stringify({ models: [
    { slug: "camel", context_window: 999 },
    { slug: "local", context_window: 400 },
    { id: "cache-id", context_window: "999" },
    { id: "cache-id", context_window: 500 },
    { id: "cache-id", context_window: 999 },
    { slug: "missing", context_window: 9007199254740992 },
  ] }));
  reply(msg, { data: [
    { model: "cache-id" },
    { model: "native" },
    { model: "missing", contextWindow: null },
    { model: "hidden", hidden: true },
  ] });
});`);
  const adapter = new CodexAdapter(), options = { entryPath, environment: { configDir } };
  const { models } = await adapter.listModels(options);
  assert.deepEqual(Object.fromEntries(models.map(model => [model.id, model.contextWindowTokens])), {
    camel: 100, snake: 200, "model-camel": 300, local: 400, "cache-id": 500, native: 800, missing: undefined,
  });
  assert.equal(Object.hasOwn(models.find(model => model.id === "missing")!, "contextWindowTokens"), false);

  await writeFile(nativeCache, "{ malformed JSON");
  const result = await adapter.listModels(options);
  assert.equal(Object.hasOwn(result.models.find(model => model.id === "native")!, "contextWindowTokens"), false);
});

test("Codex applies explicit context windows to TUI and new or resumed threads", async t => {
  const cwd = await temporary(t), configDir = join(cwd, "profile");
  const configPath = join(configDir, "config.toml"), observed = join(cwd, "thread.json");
  const fileContext = { model_context_window: 128_000, model_auto_compact_token_limit: 110_000 };
  const approval = { granular: { sandbox_approval: false } };
  await mkdir(configDir);
  await writeFile(configPath, Object.entries(fileContext).map(([key, value]) => `${key} = ${value}\n`).join(""));
  const entryPath = await appServer(cwd, `
read(msg => {
  if (msg.method === "config/read") return reply(msg, { config: { ...${JSON.stringify(fileContext)}, approval_policy: ${JSON.stringify(approval)} } });
  if (msg.method === "thread/read") return reply(msg, { thread: { id: msg.params.threadId } });
  if (msg.method === "thread/start" || msg.method === "thread/resume") {
    fs.writeFileSync(${JSON.stringify(observed)}, JSON.stringify({
      method: msg.method, threadId: msg.params.threadId, args: process.argv.slice(2), config: msg.params.config,
    }));
    return reply(msg, { thread: { id: "thread" } });
  }
  if (msg.method === "turn/start") {
    reply(msg, { turn: { id: "turn", status: "inProgress" } });
    notify("turn/completed", { threadId: "thread", turnId: "turn", turn: { id: "turn", status: "completed" } });
  }
});`);
  const adapter = new CodexAdapter();
  for (const [action, contextWindowTokens, compact] of [
    ["new", 512_001, 460_800], ["resume", 1_000_000, 900_000],
    ["new", undefined, undefined], ["resume", undefined, undefined],
  ] as const) {
    const options = { entryPath, cwd, action, contextWindowTokens, environment: { configDir },
      ...(action === "resume" && { nativeSessionId: "thread" }) };
    const tui = await adapter.prepareTuiLaunch({ options });
    const session = await adapter.openSession(options);
    try {
      if (action === "resume") await session.send("resume the thread");
      const { method, threadId, args, config } = JSON.parse(await readFile(observed, "utf8"));
      assert.equal(method, action === "resume" ? "thread/resume" : "thread/start");
      if (action === "resume") {
        assert.equal(threadId, "thread");
        assert.deepEqual(config?.approval_policy, approval);
      }
      const expected = { model_context_window: contextWindowTokens, model_auto_compact_token_limit: compact };
      for (const [key, value] of Object.entries(expected)) {
        for (const launchArgs of [tui.args, args as string[]]) {
          const overrides = launchArgs.filter((arg, index) => launchArgs[index - 1] === "-c" && arg.startsWith(key + "="));
          assert.deepEqual(overrides, value === undefined ? [] : [`${key}=${value}`]);
        }
        if (value === undefined) assert.equal(Object.hasOwn(config ?? {}, key), false);
        else assert.equal(config?.[key], value);
      }
    } finally {
      await session.close();
      await tui.cleanup?.();
    }
  }
});
