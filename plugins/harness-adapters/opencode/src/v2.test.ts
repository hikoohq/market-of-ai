import * as assert from "node:assert/strict";
import { once } from "node:events";
import { access, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { HarnessLoginStatus } from "@hikoo-core/ai-law-contracts";
import { OpenCodeAdapter } from "./index.js";
import { exportOpenCodeV2Turn } from "./v2/history.js";
import { readOpenCodeTurnEvidence } from "./v2/turn-evidence.js";

async function temporaryRoot(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "opencode-compat-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("OpenCode routes the previous v1 and supported v2 installations to their native drivers", async (t) => {
  const root = await temporaryRoot(t);
  await mkdir(join(root, "data"));
  const adapter = new OpenCodeAdapter();
  for (const [version, available, command] of [["1.19.5", true, "serve"], ["2.2.6", false, null], ["2.3.1", false, null],
    ["2.3.2-beta.1", false, null], ["2.3.2", true, "acp"], ["2.4.2", true, "acp"], ["3.0.0", false, null]] as const) {
    const entryPath = join(root, version);
    await writeFile(entryPath, `#!/bin/sh\nprintf 'opencode v%s\\n' '${version}'\n`, { mode: 0o755 });
    const installation = await adapter.probe(entryPath);
    assert.equal(installation.available, available);
    const prepare = () => adapter.prepareLaunch({ entryPath, cwd: root, action: "new" });
    if (command) assert.equal((await prepare()).args[0], command);
    else await assert.rejects(prepare, { code: "NOT_SUPPORTED" });
    if (command === "acp") {
      const auth = await adapter.authStart({ installation: { ...installation, version: null }, environment: { dataDir: join(root, "data") } });
      assert.deepEqual(auth.terminalArgs, ["auth", "login", "--standalone"]);
    }
  }
});

test("isolated v1 and v2 login fingerprints reflect replaced credentials", async t => {
  const root = await temporaryRoot(t), adapter = new OpenCodeAdapter(), dataDir = join(root, "data");
  await mkdir(join(dataDir, "opencode"), { recursive: true });
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(join(dataDir, "opencode", "opencode.db"));
  t.after(() => db.close());
  db.exec("CREATE TABLE credentials (revision INTEGER); INSERT INTO credentials VALUES (1)");
  for (const version of ["1.19.5", "2.4.2"]) {
    const entryPath = join(root, version);
    await writeFile(entryPath, `#!/bin/sh
case "$2" in
  export) cat "$XDG_DATA_HOME/credentials" ;;
  list) echo '${version.startsWith("1.") ? "1 credential" : '[{"connections":[{"type":"credential"}]}]'}' ;;
  *) echo 'opencode v${version}' ;;
esac\n`, { mode: 0o755 });
    const installation = await adapter.probe(entryPath);
    const write = async (key: string) => {
      await writeFile(join(dataDir, "opencode", "auth.json"), JSON.stringify({ fixture: { type: "api", key } }));
      await writeFile(join(dataDir, "credentials"), JSON.stringify([{ id: "same", integrationID: "fixture", active: true, key }]));
    };
    const fingerprint = async () => {
      const status: HarnessLoginStatus = await adapter.loginStatus({ installation, environment: { dataDir } });
      assert.match(status.accountFingerprint ?? "", /^[a-f0-9]{16}$/);
      return status.accountFingerprint;
    };
    await write("old");
    const before = await fingerprint();
    assert.equal(await fingerprint(), before);
    await write("new");
    const after = await fingerprint();
    assert.notEqual(after, before);
    if (version.startsWith("1.")) await write("new");
    else db.exec("UPDATE credentials SET revision = 2");
    assert.notEqual(await fingerprint(), after);
  }
});

test("OpenCode launch and standalone TUI set gateway limits in both native config formats", async t => {
  const root = await temporaryRoot(t), adapter = new OpenCodeAdapter();
  const modelEndpoint = { baseUrl: "https://gateway.example/v1", apiKey: "fixture", defaultModelId: "selected", models: [
    { id: "selected", contextLength: 256_000 }, { id: "other", contextLength: 128_000, maxOutputTokens: 16_384 },
    { id: "output-only", maxOutputTokens: 8_192 }, { id: "unknown" },
  ] };
  for (const [version, key] of [["1.19.5", "provider"], ["2.3.2", "providers"]] as const) {
    const entryPath = join(root, version);
    await writeFile(entryPath, `#!/bin/sh\nprintf '%s\\n' '${version}'\n`, { mode: 0o755 });
    const options = { entryPath, cwd: root, action: "new" as const, modelEndpoint,
      environment: { homeDir: root, configDir: root, tempDir: root } };
    const limits = (env: Record<string, string>) => JSON.parse(env.OPENCODE_CONFIG_CONTENT)[key]["vortex-gateway"].models;
    const overridden = { ...options, contextWindowTokens: 1_000_000 };
    for (const { env } of [await adapter.prepareLaunch(overridden), await adapter.prepareTuiLaunch({ options: overridden })]) {
      const models = limits(env);
      assert.deepEqual(models.selected.limit, key === "provider" ? { context: 1_000_000, output: 0 } : { context: 1_000_000 });
      assert.deepEqual(models.other.limit, { context: 128_000, output: 16_384 });
      assert.deepEqual(models["output-only"].limit, key === "provider" ? { context: 0, output: 8_192 } : { output: 8_192 });
      assert.equal(models.unknown.limit, undefined);
    }
    assert.equal(limits((await adapter.prepareLaunch(options)).env).selected.limit.context, 256_000);
  }
});

test("OpenCode probes a gateway TUI through the isolated launcher and attaches without probing", async t => {
  const root = await realpath(await temporaryRoot(t)), adapter = new OpenCodeAdapter();
  const entryPath = join(root, "opencode-fixture"), launcher = join(root, "launcher"), observed = join(root, "version.json");
  const cwd = join(root, "workspace"), homeDir = join(root, "identity");
  await Promise.all([mkdir(cwd), mkdir(homeDir)]);
  await writeFile(launcher, '#!/bin/sh\nexport FIXTURE_LAUNCHED=1\nexec "$@"\n', { mode: 0o755 });
  await writeFile(entryPath, `#!${process.execPath}
if (process.argv[2] !== "--version") process.exit(2);
require("node:fs").writeFileSync(${JSON.stringify(observed)}, JSON.stringify({
  cwd: process.cwd(), home: process.env.HOME, launcher: process.env.FIXTURE_LAUNCHED,
  parentOnly: process.env.HIKOO_VERSION_TEST_PARENT_ONLY, launcherPath: process.env.HIKOO_SANDBOX_EXEC,
}));
console.log("2.3.2");
`, { mode: 0o755 });
  const previous = process.env.HIKOO_VERSION_TEST_PARENT_ONLY;
  process.env.HIKOO_VERSION_TEST_PARENT_ONLY = "fixture-parent-only";
  t.after(() => {
    if (previous === undefined) delete process.env.HIKOO_VERSION_TEST_PARENT_ONLY;
    else process.env.HIKOO_VERSION_TEST_PARENT_ONLY = previous;
  });
  const options = { entryPath, cwd, action: "resume" as const, nativeSessionId: "ses_fixture",
    modelEndpoint: { baseUrl: "https://gateway.example/v1", apiKey: "fixture", defaultModelId: "fixture" },
    environment: { homeDir, tempDir: root, env: { HIKOO_SANDBOX_EXEC: launcher, HIKOO_SANDBOX_WRITE_BOUNDARY: "1" } } };
  const attached = await adapter.prepareTuiLaunch({ options, connection: { mode: "attach", url: "http://127.0.0.1:1", env: {} } });
  assert.equal(attached.mode, "attach");
  await assert.rejects(access(observed), { code: "ENOENT" });
  const plan = await adapter.prepareTuiLaunch({ options });
  assert.deepEqual(JSON.parse(await readFile(observed, "utf8")), { cwd, home: homeDir, launcher: "1" });
  assert.equal(JSON.parse(plan.env.OPENCODE_CONFIG_CONTENT).providers["vortex-gateway"].models.fixture.name, "fixture");
  const native = await adapter.prepareTuiLaunch({ options: { ...options, modelEndpoint: undefined,
    permissionMode: "inherit", systemPrompt: "Native instructions" } });
  const config = JSON.parse(native.env.OPENCODE_CONFIG_CONTENT ?? "{}");
  assert.equal(config.agents?.[config.default_agent]?.system, "Native instructions");
});

test("OpenCode rejects native context overrides before preparing or starting a process", async t => {
  const root = await temporaryRoot(t), adapter = new OpenCodeAdapter();
  for (const contextWindowTokens of [128_000, 512_000, 1_000_000]) {
    const options = { entryPath: join(root, "unavailable"), cwd: root, action: "new" as const,
      model: "native/model", contextWindowTokens };
    for (const prepare of [() => adapter.prepareLaunch(options), () => adapter.openSession(options),
      () => adapter.prepareTuiLaunch({ options })]) {
      await assert.rejects(prepare, { code: "NOT_SUPPORTED", message: /only when using a model gateway/ });
    }
  }
});

test("OpenCode v2 retains early ACP commands and routes them to the owning session", async t => {
  const cwd = await temporaryRoot(t);
  const entryPath = join(cwd, "acp-fixture"), observed = join(cwd, "prompt.jsonl");
  await writeFile(entryPath, `#!${process.execPath}
const send = frame => console.log(JSON.stringify({ jsonrpc: "2.0", ...frame }));
const [action, method, sessionId] = process.argv.slice(2);
if (action === "--version") return console.log("2.3.2");
if (action === "session" && method === "export") return console.log(JSON.stringify({ info: { id: sessionId }, messages: [] }));
const update = (sessionId, availableCommands) => send({ method: "session/update", params: { sessionId,
  update: { sessionUpdate: "available_commands_update", availableCommands } } });
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
  if (method === "session/new") {
    update("ses_fixture", [{ name: "repo:review", description: "Review project files", input: { hint: "file" } }]);
    update("ses_other", [{ name: "other" }]);
    send({ id, result: { sessionId: "ses_fixture", configOptions: [] } });
  }
  if (method === "session/prompt") {
    require("node:fs").appendFileSync(${JSON.stringify(observed)}, JSON.stringify(params) + "\\n");
    update("ses_other", [{ name: "unrelated" }]);
    update("ses_fixture", []);
    send({ id, result: { stopReason: "end_turn" } });
  }
});
`, { mode: 0o755 });
  const session = await new OpenCodeAdapter().openSession({ entryPath, cwd, action: "new", environment: await profile(join(cwd, "profile")) });
  try {
    assert.deepEqual((await session.status()).availableCommands, [
      { name: "repo:review", description: "Review project files", argHint: "file", dispatch: "prompt" },
    ]);
    const events: unknown[] = [];
    session.onEvent(event => { if (event.type === "commands") events.push(event.commands); });
    assert.equal((await session.invokeCommand!("repo:review", "src/main.ts")).complete, true);
    assert.deepEqual(events, [[]]);
    assert.deepEqual((await session.status()).availableCommands, []);
    await assert.rejects(session.invokeCommand!("repo:review"), { code: "NOT_SUPPORTED" });
    assert.equal((await session.invokeCommand!("compact")).complete, true);
    assert.deepEqual((await readFile(observed, "utf8")).trim().split("\n").map(line => JSON.parse(line)), [
      { sessionId: "ses_fixture", prompt: [{ type: "text", text: "/repo:review src/main.ts" }] },
      { sessionId: "ses_fixture", prompt: [{ type: "text", text: "/compact" }] },
    ]);
  } finally { await session.close(); }
});

function assistant(id: string, tokens: object, content: unknown[] = []) {
  return { id, type: "assistant", model: { id: "test-model" }, time: { completed: 1 }, tokens, content };
}

const input = { id: "new-request", type: "user", text: "same prompt" };
const read = { type: "tool", id: "native-call", name: "read",
  state: { status: "completed", input: { path: "materials.json" }, content: [{ type: "text", text: "read back" }] } };

test("OpenCode uses only the completed assistant steps for the same request, keeps native zero and omits any unreported total", () => {
  const previous = [{ ...input, id: "old-request" }, assistant("old-reply", { input: 888 }, [read])];
  const readStep = assistant("reply-1", { input: 12, output: 2, reasoning: 0, cache: { read: 0, write: 0 }, total: 14 }, [read]);
  const finalStep = assistant("reply-2", { input: 0, output: 4, reasoning: 0, cache: { read: 9, write: 0 } });
  assert.deepEqual(readOpenCodeTurnEvidence(previous, [...previous, input, readStep, finalStep], input.text), {
    nativeTurnId: input.id, observedModel: "test-model", toolObservable: true,
    toolCalls: [{ callId: "native-call", name: "read", status: "completed" }],
    turnUsage: { source: "opencode_native_completed_assistant_messages", inputTokens: 12, outputTokens: 6,
      cachedInputTokens: 9, cacheWriteInputTokens: 0, reasoningOutputTokens: 0, responseIds: ["reply-1", "reply-2"] },
  });
  assert.equal(readOpenCodeTurnEvidence(previous, [input, readStep], input.text), undefined);
  assert.equal(readOpenCodeTurnEvidence(previous, [...previous, input, readStep, { ...input, id: "other" }], input.text), undefined);
});

test("OpenCode meters a cancelled assistant receipt without attesting its model, tools or cost", () => {
  const tokens = { input: 13, output: 4, cache: { read: 3, write: 1 } };
  const stopped = { ...assistant("billed", tokens, [read]), time: {}, error: { type: "aborted" }, cost: 0.03 };
  const placeholder = { ...stopped, id: "placeholder", tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } };
  const next = { ...input, id: "next" };
  const rows = [input, stopped, placeholder, assistant("unbilled", { input: -1, output: 2 }), next, assistant("other", tokens)];
  assert.deepEqual(readOpenCodeTurnEvidence([], rows, input.text, { allowIncomplete: true }), { nativeTurnId: input.id,
    turnUsage: { source: "opencode_native_completed_assistant_messages", responseIds: ["billed"],
      inputTokens: 13, outputTokens: 4, cachedInputTokens: 3, cacheWriteInputTokens: 1 },
  });
  const first = assistant("first", { input: 5, output: 4, cache: { write: 2 } });
  const second = assistant("second", { input: 7, reasoning: 6 });
  assert.deepEqual(readOpenCodeTurnEvidence([], [input, first, second], input.text)?.turnUsage, {
    source: "opencode_native_completed_assistant_messages", responseIds: ["first", "second"],
    inputTokens: 12, outputTokens: 10, reasoningOutputTokens: 6, cacheWriteInputTokens: 2,
  });
});

test("OpenCode distinguishes a recorded zero from missing usage or an unpaired tool", () => {
  const zero = readOpenCodeTurnEvidence([], [input, assistant("zero", { input: 0, total: 0 })], input.text);
  assert.equal(zero?.turnUsage?.totalTokens, 0);
  assert.deepEqual(zero?.toolCalls, []);
  assert.equal(zero?.toolObservable, true);
  const incomplete = assistant("partial", { input: -1 }, [{ ...read, state: { status: "running", input: {} } }]);
  const missing = readOpenCodeTurnEvidence([], [input, incomplete], input.text);
  assert.equal(missing?.turnUsage, undefined);
  assert.equal(missing?.toolObservable, undefined);
  assert.equal(missing?.toolCalls, undefined);
  assert.equal(readOpenCodeTurnEvidence([], [input, { ...incomplete, time: {} }], input.text), undefined);
  const errored = assistant("error-tool", { input: 1 }, [{ ...read, state: { status: "error", input: {}, error: { type: "tool" } } }]);
  assert.equal(readOpenCodeTurnEvidence([], [input, errored], input.text)?.toolCalls?.[0].status, "error");
});

test("OpenCode reports only the new turn's complete native USD estimate, including an observed zero", () => {
  const prior = [{...input, id: "prior"}, {...assistant("old-answer", {}), cost: 95}];
  const first = {...assistant("step-a", {}), cost: 0.01};
  const last = {...assistant("step-b", {}), cost: 0.02};
  const estimate = (messages: unknown[]) =>
    readOpenCodeTurnEvidence(prior, [...prior, input, ...messages], input.text)?.turnUsage?.estimatedCost;
  assert.deepEqual(estimate([first, last, {id:"end",type:"idle"}]), {
    amount: 0.03, currency: "USD", source: "opencode_assistant_message_cost", responseIds: ["step-a", "step-b"],
  });
  assert.equal(estimate([{...first, cost: 0}])?.amount, 0);
  for (const cost of [undefined, null, -1, NaN, Infinity, "0.03"]) {
    assert.equal(estimate([first, {...last, cost}]), undefined);
  }
  assert.equal(estimate([first, first]), undefined);
  assert.equal(estimate([first, {id:"compact", type:"compaction"}, last]), undefined);
});

test("OpenCode v2 accepts its exported message envelope only for the requested native session", async (t) => {
  const root = await temporaryRoot(t);
  const entryPath = join(root, "opencode");
  await writeFile(entryPath, `#!/bin/sh\nprintf '%s\\n' '{"info":{"id":"ses_expected"},"messages":[]}'\n`, { mode: 0o755 });
  const options = { entryPath, cwd: root, nativeSessionId: "ses_expected" };
  assert.deepEqual(await exportOpenCodeV2Turn(options), []);
  assert.equal(await exportOpenCodeV2Turn({ ...options, nativeSessionId: "ses_other" }), undefined);
});

const legacyCli = process.env.HIKOO_TEST_OPENCODE_V1, acpCli = process.env.HIKOO_TEST_OPENCODE_V2;

async function profile(root: string) {
  const dirs = { homeDir: join(root, "home"), configDir: join(root, "config"), dataDir: join(root, "data"),
    stateDir: join(root, "state"), cacheDir: join(root, "cache"), tempDir: join(root, "tmp") };
  await Promise.all(Object.values(dirs).map(dir => mkdir(dir, { recursive: true })));
  const models = join(root, "models.json");
  await writeFile(models, "{}");
  return { ...dirs, env: { OPENCODE_MODELS_PATH: models, OPENCODE_DISABLE_AUTOUPDATE: "1" } };
}

test("real OpenCode v2 reads and resumes the conversation created by v1", { skip: !legacyCli || !acpCli, timeout: 70_000 }, async t => {
  const cwd = await temporaryRoot(t), environment = await profile(join(cwd, "profile"));
  const server = createServer((request, response) => {
    request.resume();
    const chunk = (delta: object, finish_reason: string | null) => "data: " + JSON.stringify({ id: "test", object: "chat.completion.chunk",
      created: 1, model: "trial", choices: [{ index: 0, delta, finish_reason }] }) + "\n\n";
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(chunk({ role: "assistant", content: "migration reply" }, null) + chunk({}, "stop") + "data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  t.after(() => { server.closeAllConnections(); server.close(); });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const adapter = new OpenCodeAdapter(), options = { cwd, environment, modelEndpoint: { providerId: "trial", protocol: "openai-chat" as const,
    defaultModelId: "trial", baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: "local-test" } };
  const first = await adapter.openSession({ ...options, entryPath: legacyCli!, action: "new" });
  const nativeSessionId = first.nativeSessionId;
  try { assert.equal((await first.send("v1 migration test")).text, "migration reply"); } finally { await first.close(); }
  assert.ok(nativeSessionId);
  const history = await adapter.readHistory({ cwd, environment, entryPath: acpCli!, nativeSessionId });
  assert.ok(history.messages.some(message => message.parts.some(part => part.type === "text" && part.text === "v1 migration test")));
  const resumed = await adapter.openSession({ ...options, entryPath: acpCli!, action: "resume", nativeSessionId });
  try { assert.equal(resumed.nativeSessionId, nativeSessionId); } finally { await resumed.close(); }
});

test("real OpenCode v2 shares an identity and logs out the selected member with an unversioned installation", { skip: !acpCli, timeout: 40_000 }, async t => {
  const root = await temporaryRoot(t), identity = join(root, "identity"), member = join(root, "member");
  const source = await profile(identity), target = await profile(member), data = join(source.dataDir, "opencode");
  await mkdir(data);
  await writeFile(join(data, "auth.json"), JSON.stringify({ openai: { type: "api", key: "local-test" } }), { mode: 0o600 });
  const adapter = new OpenCodeAdapter(), installation = { ...await adapter.probe(acpCli!), version: null };
  await adapter.shareLogin({ installation, identityProfileDir: identity, harnessDir: member, nativeDir: join(root, "native", "opencode") });
  assert.equal((await adapter.loginStatus({ installation, environment: target })).state, "logged-in");
  await assert.rejects(access(join(target.dataDir, "opencode", "auth.json")), { code: "ENOENT" });
  assert.equal((await adapter.authLogout({ installation, environment: target })).loggedOut, true);
  assert.equal((await adapter.loginStatus({ installation, environment: target })).state, "logged-out");
  const alias = await profile(join(root, "alias"));
  await symlink(data, join(alias.dataDir, "opencode"), "dir");
  await assert.rejects(adapter.authLogout({ installation, environment: alias }), { code: "FAILED_PRECONDITION" });
  assert.equal((await adapter.loginStatus({ installation, environment: source })).state, "logged-in");
});
