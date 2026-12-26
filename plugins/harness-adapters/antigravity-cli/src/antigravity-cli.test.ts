import * as assert from "node:assert/strict";
import { promises as filesystem } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { projectQuotaForBuckets } from "@hikoo-core/ai-law-contracts";
import {
  appendAntigravityMcpMappingPrompt,
  createAntigravityCliAdapter,
  disambiguateAntigravityMcpServers,
  isSupportedAntigravityCliVersion,
  parseAntigravityCliVersion,
  parseAntigravityModels,
  readReservedMcpServerNames,
  splitAntigravityModelEffort,
} from "./index.js";

const MODELS_JSON = JSON.stringify({
  status: "SUCCESS",
  num_turns: 0,
  command: { name: "models", data: { models: [
    { id: "gemini-3-pro", label: "Gemini 3 Pro" },
    { id: "gemini-3-flash", label: "Gemini 3 Flash" },
    { id: "gemini-4-hydrogen-xhigh", label: "Gemini 4 Hydrogen (xhigh)" },
    { id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen" },
    { id: "gemini-4-hydrogen-low", label: "Gemini 4 Hydrogen (low)" },
    { id: "claude-sonnet-4-6-high", label: "Claude Sonnet 4.6 (High)" },
    { id: "claude-sonnet-4-6-low", label: "Claude Sonnet 4.6 - low" },
  ] } },
});

test("agy usage refresh runs only on explicit request and projects independent supported buckets", async t => {
  const root = await mkdtemp(join(tmpdir(), "agy-quota-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const executable = join(root, "agy-fixture.mjs");
  const stamp = join(root, "args.json");
  const resets = ["2030-01-01T05:00:00.000Z", "2030-01-06T00:00:00.000Z", "2030-01-04T03:00:00.000Z",
    "2030-01-01T04:00:00.000Z", "2030-01-07T00:00:00.000Z"];
  const longModel = "gpt-" + "x".repeat(180);
  const groups = [
    { buckets: [
      { id: "gemini-5h", remaining_fraction: 0.75, reset_time: resets[0] },
      { id: "gemini-weekly", remaining_fraction: 0.5, reset_time: resets[1] },
      { id: "gemini-argon-wtu-weekly", remaining_fraction: 0.375, reset_time: resets[2] },
      { id: "unknown", remaining_fraction: 0.1 },
    ] },
    { label: "Third party", models: [{ id: "openai/gpt-5" }, { model: "o3" }, longModel,
      ...Array.from({ length: 37 }, (_, index) => `gpt-extra-${index}`)],
      buckets: [{ id: "3p-5h", remaining_fraction: 0.25, reset_time: resets[3] }] },
    { models: "claude-sonnet-4-6", buckets: [{ id: "3p-weekly", remaining_fraction: 0.125, reset_time: resets[4] }] },
  ];
  await writeFile(executable, [
    "#!" + process.execPath,
    'import * as fs from "node:fs";',
    'fs.writeFileSync(' + JSON.stringify(stamp) + ', JSON.stringify({ args: process.argv.slice(2), home: process.env.HOME }));',
    'console.log(' + JSON.stringify(JSON.stringify({ groups })) + ');',
  ].join("\n"), { mode: 0o700 });
  const adapter = createAntigravityCliAdapter();
  const passive = { environment: { configDir: root }, entryPath: executable, manual: false };
  assert.equal(await adapter.readQuotaOffline(passive), null);
  await assert.rejects(readFile(stamp), { code: "ENOENT" });
  const active = { ...passive, manual: true };
  const quota = await adapter.readQuotaOffline(active);
  assert.ok(quota);
  assert.deepEqual(quota.windows?.map(({ bucket, key, label, usedPercent, resetsAt }) => [bucket, key, label, usedPercent, resetsAt]), [
    ["gemini", "gemini-5h", "Gemini 5h", 25, resets[0]],
    ["gemini", "gemini-weekly", "Gemini 7d", 50, resets[1]],
    ["gemini-argon", "gemini-argon-wtu-weekly", "Gemini Argon 7d", 62.5, resets[2]],
    ["3p", "3p-5h", "GPT 5h", 75, resets[3]],
    ["3p", "3p-weekly", "Claude 7d", 87.5, resets[4]],
  ]);
  const thirdParty = quota.windows?.find(window => window.key === "3p-5h");
  assert.deepEqual(thirdParty?.models?.slice(0, 3), ["openai/gpt-5", "o3", longModel.slice(0, 160)]);
  assert.equal(thirdParty?.models?.length, 32);
  assert.equal(thirdParty?.group, undefined);
  const snapshot = { ...quota, scope: "harness" as const, scopeId: "antigravity-cli" };
  for (const [model, expected] of [
    ["gemini-4-argon-high", [resets[2]]], ["gemini-4-neon", resets.slice(0, 2)],
    ["claude-sonnet-4-6-high", resets.slice(3)], ["custom-lab-x1", resets],
  ] as const) {
    assert.deepEqual(projectQuotaForBuckets(snapshot, adapter.resolveModelQuotaBuckets(model)).windows?.map(window => window.resetsAt), expected);
  }
  await rm(stamp);
  assert.equal((await adapter.readQuotaOffline(active))?.cooldownUntil, undefined);
  assert.deepEqual(JSON.parse(await readFile(stamp, "utf8")), { args: ["usage", "--json"], home: root });
  await rm(stamp);
  const automatic = await adapter.readQuotaOffline({ ...passive, allowOnline: true });
  assert.deepEqual(automatic?.windows, quota.windows);
  assert.deepEqual(JSON.parse(await readFile(stamp, "utf8")), { args: ["usage", "--json"], home: root });
});

type PermissionRequest = {
  toolCall: Record<string, unknown>;
  updates?: { sessionId?: string; update: Record<string, unknown> }[];
};

type FakeAgyOptions = {
  acpHelp?: boolean;
  modelsOutput?: string;
  modelsExit?: number;
  antigravitySystemPrompt?: boolean;
  permissions?: PermissionRequest[];
};

function fakeScript(argvFile: string, stateFile: string, options: FakeAgyOptions = {}) {
  const acpHelp = options.acpHelp !== false;
  const agySystemPrompt = options.antigravitySystemPrompt === true;
  return `#!${process.execPath}
import { writeFileSync } from "node:fs";
const args = process.argv.slice(2);
writeFileSync(${JSON.stringify(argvFile)}, args.join(" "));
if (args.includes("--version")) { process.stdout.write("agy 1.5.0\\n", () => process.exit(0)); }
else if (args[0] === "acp" && args[1] === "--help") {
  process.stdout.write(${JSON.stringify(acpHelp ? "Usage: agy acp\n" : "unknown command\n")}, () => process.exit(${acpHelp ? 0 : 1}));
}
else if (args.includes("models")) {
  process.stdout.write(${JSON.stringify(options.modelsOutput ?? MODELS_JSON)}, () => process.exit(${options.modelsExit ?? 0}));
}
else {
const { JsonRpcPeer, LineTransport } = await import(${JSON.stringify(import.meta.resolve("@hikoo-core/ai-tide-core"))});
const peer = new JsonRpcPeer(new LineTransport({ input: process.stdin, output: process.stdout }));
const sessionId = "fixture-agy";
const state = { model: "gemini-3-flash", thoughtLevel: "low", calls: [], modelAttempts: [], opened: null };
const thoughtLevels = (model) => model === "gemini-3-flash"
  ? ["low", "medium"] : ["low", "medium", "high", "xhigh", "max"];
const configOptions = () => [
  { id: "model", currentValue: state.model, options: [
    { value: "gemini-3-flash", name: "Gemini 3 Flash" },
    { value: "gemini-3-pro", name: "Gemini 3 Pro" },
    { value: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
  ] },
  { id: "thought_level", currentValue: state.thoughtLevel,
    options: thoughtLevels(state.model).map(value => ({ value })) },
];
const save = () => writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify(state));
save();
peer.onRequest("initialize", () => ({
  protocolVersion: 1,
  agentCapabilities: ${agySystemPrompt ? "{ _meta: { antigravity: { systemPrompt: { append: true } } } }" : "{}"},
  authMethods: [],
}));
peer.onRequest("session/new", (params) => {
  state.opened = params;
  save();
  return { sessionId, configOptions: configOptions() };
});
peer.onRequest("session/set_config_option", ({ configId, value }) => {
  if (configId === "model") {
    state.modelAttempts.push(value);
    if (value !== "gemini-3-flash" && value !== "gemini-3-pro" && value !== "gemini-4-hydrogen") {
      save();
      throw new Error("unknown model " + value);
    }
    state.model = value;
    if (!thoughtLevels(value).includes(state.thoughtLevel)) state.thoughtLevel = "low";
  } else if (configId === "thought_level") {
    if (!thoughtLevels(state.model).includes(value)) {
      throw new Error("thought level " + value + " is not available for " + state.model);
    }
    state.thoughtLevel = value;
  } else {
    throw new Error("unknown config option " + configId);
  }
  state.calls.push(configId + "=" + value);
  save();
  return { configOptions: configOptions() };
});
peer.onRequest("session/prompt", async () => {
  const outcomes = [];
  const firstServer = state.opened?.mcpServers?.[0]?.name || "team";
  const requests = ${JSON.stringify(options.permissions ?? null)} ?? [
    { toolCall: { name: "mcp__" + firstServer + "__echo" } }, { toolCall: { name: "shell" } },
  ];
  for (const [index, request] of requests.entries()) {
    const toolCallId = request.toolCall.toolCallId ?? "call-" + index;
    for (const notification of request.updates ?? []) {
      peer.notify("session/update", { sessionId: notification.sessionId ?? sessionId, update: { ...notification.update, toolCallId } });
    }
    const options = ["allow_always", "allow_once", "reject_always", "reject_once"].map(kind => ({ kind, optionId: kind }));
    const outcome = await peer.call("session/request_permission", {
      sessionId, toolCall: { ...request.toolCall, toolCallId }, options,
    });
    outcomes.push(outcome.outcome.optionId);
  }
  peer.notify("session/update", { sessionId, update: { sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: JSON.stringify(outcomes) } } });
  return { stopReason: "end_turn" };
});
}
`;
}

async function fakeAgy(t: { after(callback: () => unknown): void }, options: FakeAgyOptions = {}) {
  const root = await mkdtemp(join(tmpdir(), "hikoo-agy-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const argvFile = join(root, "argv.txt");
  const stateFile = join(root, "state.json");
  const script = join(root, "agy.mjs");
  await writeFile(script, fakeScript(argvFile, stateFile, options), { mode: 0o700 });
  await chmod(script, 0o700);
  return { root, script, argvFile, stateFile };
}

test("W2-31 Antigravity ACP and TUI share a Windows copy until both sessions close", { skip: process.platform === "win32" }, async t => {
  const { root, script } = await fakeAgy(t), homeDir = join(root, "Users Test User 技能配置");
  const dirPath = join(homeDir, "frozen skill"), entryFile = join(dirPath, "SKILL.md");
  await mkdir(dirPath, { recursive: true });
  await writeFile(entryFile, "# Frozen\n");
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { value: "win32" });
  const attempts: string[] = [];
  t.mock.method(filesystem, "symlink", async (_source: string, _target: string, type: string) => {
    attempts.push(type);
    throw Object.assign(new Error("Fixture refuses junction"), { code: "EPERM" });
  });
  syncBuiltinESMExports();
  t.after(() => { Object.defineProperty(process, "platform", platform); t.mock.restoreAll(); syncBuiltinESMExports(); });
  const options = { entryPath: script, cwd: root, action: "new" as const, skills: [{ name: "fixture", dirPath, entryFile }],
    environment: { homeDir } };
  const adapter = createAntigravityCliAdapter(), mounted = join(homeDir, ".agents", "skills", "fixture");
  try {
    const session = await adapter.openSession(options);
    t.after(() => session.close());
    const tui = await adapter.prepareTuiLaunch({ options });
    try {
      await session.close();
      assert.equal(await readFile(join(mounted, "SKILL.md"), "utf8"), "# Frozen\n");
      assert.deepEqual(attempts, ["junction"]);
    } finally { await tui.cleanup?.(); }
    await assert.rejects(lstat(mounted), { code: "ENOENT" });
    assert.equal(await readFile(entryFile, "utf8"), "# Frozen\n");
  } finally { t.diagnostic("Antigravity mount attempts " + JSON.stringify(attempts)); }
});

test("antigravity-cli parses versions and requires ACP-capable 1.5+", () => {
  assert.deepEqual(["agy 1.5.0\n", "v1.6.2", "agy 1.4.9"].map(parseAntigravityCliVersion),
    ["1.5.0", "1.6.2", "1.4.9"]);
  assert.equal(parseAntigravityCliVersion("opencode v2.3.2"), null);
  assert.deepEqual(["1.5.0", "1.4.9", "2.0.0"].map(isSupportedAntigravityCliVersion), [true, false, true]);
});

test("antigravity-cli probes agy --version and rejects builds without agy acp", async (t) => {
  const adapter = createAntigravityCliAdapter();
  const good = await fakeAgy(t);
  const info = await adapter.probe(good.script);
  assert.deepEqual([info.version, info.available], ["1.5.0", true]);
  const old = await fakeAgy(t, { acpHelp: false });
  const rejected = await adapter.probe(old.script);
  assert.deepEqual([rejected.version, rejected.available, rejected.reason], ["1.5.0", false, "ACP_UNSUPPORTED"]);
});

test("antigravity-cli aggregates per-model efforts with grouping none and degrades empty on CLI failure", async (t) => {
  const adapter = createAntigravityCliAdapter();
  const good = await fakeAgy(t);
  const listed = await adapter.listModels({ entryPath: good.script, environment: { env: {} }, timeoutMs: 3_000 });
  assert.equal(await readFile(good.argvFile, "utf8"), "--output-format json models");
  assert.deepEqual(listed, {
    grouping: "none",
    source: "cli",
    models: [
      { id: "gemini-3-pro", label: "Gemini 3 Pro", reasoningEfforts: [], quotaBuckets: ["gemini"] },
      { id: "gemini-3-flash", label: "Gemini 3 Flash", reasoningEfforts: [], quotaBuckets: ["gemini"] },
      { id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen", reasoningEfforts: ["low", "xhigh"], quotaBuckets: ["gemini"] },
      { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", reasoningEfforts: ["low", "high"], quotaBuckets: ["3p"] },
    ],
  });
  assert.deepEqual(parseAntigravityModels('{"models":[{"id":"root-shape"}]}'), []);
  // Chained known suffixes must not fold twice so catalog selection matches legacy raw-ID launch.
  assert.deepEqual(
    parseAntigravityModels(JSON.stringify({
      status: "SUCCESS",
      command: { name: "models", data: { models: [
        { id: "a-b-max-high", label: "A B Max High" },
        { id: "bare-no-label" },
        { id: "bare-no-label-high", label: "Bare No Label (high)" },
      ] } },
    })),
    [
      { id: "a-b-max-high", label: "A B Max High", reasoningEfforts: [] },
      { id: "bare-no-label", label: "Bare No Label", reasoningEfforts: ["high"] },
    ],
  );
  const tuiChained = await adapter.prepareTuiLaunch({
    options: { entryPath: good.script, cwd: good.root, action: "new", model: "a-b-max-high", environment: { homeDir: good.root } },
  });
  await tuiChained.cleanup?.();
  assert.deepEqual(tuiChained.args, ["--model", "a-b-max", "--effort", "high"]);

  const failing = await fakeAgy(t, { modelsExit: 1 });
  const empty = await adapter.listModels({ entryPath: failing.script, environment: { env: {} }, timeoutMs: 3_000 });
  assert.deepEqual(empty, { models: [], grouping: "none", source: "cli" });

  const tuiNew = await adapter.prepareTuiLaunch({
    options: { entryPath: good.script, cwd: good.root, action: "new", model: "gemini-4-hydrogen", reasoningEffort: "xhigh", environment: { homeDir: good.root } },
  });
  await tuiNew.cleanup?.();
  assert.deepEqual(tuiNew.args, ["--model", "gemini-4-hydrogen", "--effort", "xhigh"]);

  const tuiLegacy = await adapter.prepareTuiLaunch({
    options: { entryPath: good.script, cwd: good.root, action: "new", model: "gemini-4-hydrogen-xhigh", environment: { homeDir: good.root } },
  });
  await tuiLegacy.cleanup?.();
  assert.deepEqual(tuiLegacy.args, ["--model", "gemini-4-hydrogen", "--effort", "xhigh"]);

  const tuiOverride = await adapter.prepareTuiLaunch({
    options: { entryPath: good.script, cwd: good.root, action: "new", model: "gemini-4-hydrogen-xhigh", reasoningEffort: "high", environment: { homeDir: good.root } },
  });
  await tuiOverride.cleanup?.();
  assert.deepEqual(tuiOverride.args, ["--model", "gemini-4-hydrogen", "--effort", "high"]);

  const tuiBare = await adapter.prepareTuiLaunch({
    options: { entryPath: good.script, cwd: good.root, action: "new", model: "gemini-3-pro", reasoningEffort: "default", environment: { homeDir: good.root } },
  });
  await tuiBare.cleanup?.();
  assert.deepEqual(tuiBare.args, ["--model", "gemini-3-pro"]);
});

test("antigravity-cli applies thought_level after the model switch", async (t) => {
  const fixture = await fakeAgy(t);
  const adapter = createAntigravityCliAdapter();
  const session = await adapter.openSession({
    entryPath: fixture.script, cwd: fixture.root, action: "new",
    model: "gemini-3-pro", reasoningEffort: "high",
  });
  t.after(() => session.close());
  const state = JSON.parse(await readFile(fixture.stateFile, "utf8"));
  assert.deepEqual(state.calls, ["model=gemini-3-pro", "thought_level=high"]);
  assert.deepEqual([state.model, state.thoughtLevel], ["gemini-3-pro", "high"]);
});

test("antigravity-cli maps a combo model id to the ACP base model before the thought level", async (t) => {
  assert.deepEqual(splitAntigravityModelEffort("gemini-4-hydrogen-xhigh"),
    { model: "gemini-4-hydrogen", effort: "xhigh" });
  assert.deepEqual(splitAntigravityModelEffort("gemini-3-pro"), { model: "gemini-3-pro" });
  const adapter = createAntigravityCliAdapter();
  for (const [reasoningEffort, expected] of [[undefined, "xhigh"], ["high", "high"]] as const) {
    const fixture = await fakeAgy(t);
    const session = await adapter.openSession({
      entryPath: fixture.script, cwd: fixture.root, action: "new",
      model: "gemini-4-hydrogen-xhigh", reasoningEffort,
    });
    try {
      const state = JSON.parse(await readFile(fixture.stateFile, "utf8"));
      assert.deepEqual(state.modelAttempts, ["gemini-4-hydrogen"]);
      assert.deepEqual(state.calls, ["model=gemini-4-hydrogen", "thought_level=" + expected]);
      assert.deepEqual([state.model, state.thoughtLevel], ["gemini-4-hydrogen", expected]);
    } finally {
      await session.close();
    }
  }
});

test("antigravity-cli declines an effort excluded by the attached model", async t => {
  const { script: entryPath, root: cwd, stateFile } = await fakeAgy(t);
  await assert.rejects(createAntigravityCliAdapter().openSession({
    entryPath, cwd, action: "new", model: "gemini-3-flash", reasoningEffort: "max",
  }), /does not offer the requested reasoning effort/);
  assert.deepEqual(JSON.parse(await readFile(stateFile, "utf8")).calls, []);
});

test("antigravity-cli resolves ACP permissions with one-time decisions", async t => {
  const fixture = await fakeAgy(t, { permissions: [
    { toolCall: { name: "mcp__team__echo" } },
    { toolCall: { name: "read_file" } },
    { toolCall: { _meta: { toolName: "list_dir" } } },
    { toolCall: { name: "grep_search" } },
    { toolCall: { name: "write_file" } },
    { toolCall: { name: "shell" } },
  ] });
  for (const [name, options, readDecision, writeDecision] of [
    ["default", {}, "allow_once", "allow_once"],
    ["inherit", { permissionMode: "inherit" }, "allow_once", "allow_once"],
    ["edits", { permissionMode: "edits" }, "allow_once", "allow_once"],
    ["full-access", { permissionMode: "full-access" }, "allow_once", "allow_once"],
    ["read-only", { permissionMode: "read-only" }, "allow_once", "reject_once"],
    ["assessment", { assessmentWorkspace: true, permissionMode: "read-only" }, "reject_once", "reject_once"],
    ["omit tools", { omitTools: true, permissionMode: "read-only" }, "reject_once", "reject_once"],
  ] as const) {
    await t.test(name, async () => {
      const session = await createAntigravityCliAdapter().openSession({
        entryPath: fixture.script, cwd: fixture.root, action: "new", ...options,
        environment: { homeDir: fixture.root },
        mcpServers: [{ name: "team", transport: "stdio", command: process.execPath }],
      });
      try {
        if (name === "default") assert.equal(await session.fileSize?.(), 0);
        const result = await session.send("Check permissions");
        assert.equal(result.complete, true);
        assert.deepEqual(JSON.parse(result.text ?? ""), ["allow_once", readDecision, readDecision, readDecision, writeDecision, writeDecision]);
        if (name === "default") assert.ok((await session.fileSize?.())! > 0);
      } finally {
        await session.close();
      }
      if (name === "default") assert.equal(await session.fileSize?.(), null);
    });
  }
});

test("antigravity-cli read-only permissions recognize configured lazy MCP calls by structured tool and server names", async t => {
  const groupInput = { ServerName: "hikoo-group-chat-session-2", ToolName: "send_message", Arguments: {} };
  const secretary = "hikoo-secretary-session", relay = "hikoo-relay";
  const lazy = (rawInput: unknown) => ({ name: "call_mcp_tool", rawInput });
  const groupUpdate = { sessionUpdate: "tool_call_update", rawInput: groupInput };
  const requests: Array<[string, "allow_once" | "reject_once", PermissionRequest]> = [
    ["object input", "allow_once", { toolCall: lazy(groupInput) }],
    ["JSON string input", "allow_once", { toolCall: lazy(JSON.stringify({ ServerName: secretary, ToolName: "list_groups" })) }],
    ["update name and input", "allow_once", { toolCall: {}, updates: [
      { update: { sessionUpdate: "tool_call", _meta: { toolName: "call_mcp_tool" } } }, { update: groupUpdate },
    ] }],
    ["list resources", "allow_once", { toolCall: { name: "list_resources", rawInput: { ServerName: relay } } }],
    ["read resource", "allow_once", { toolCall: { _meta: { toolName: "read_resource" }, rawInput: { ServerName: relay } } }],
    ["unbound global name", "reject_once", { toolCall: lazy({ ...groupInput, ServerName: "hikoo-group-chat" }) }],
    ["unconfigured server", "reject_once", { toolCall: lazy({ ...groupInput, ServerName: "evil-mcp" }), updates: [{ update: groupUpdate }] }],
    ["missing tool name", "reject_once", { toolCall: lazy({ ServerName: groupInput.ServerName }) }],
    ["input from a different session", "reject_once", {
      toolCall: { name: "call_mcp_tool" }, updates: [{ sessionId: "another-session", update: groupUpdate }],
    }],
    ["shell", "reject_once", { toolCall: { name: "shell" } }],
    ["write_file with an MCP title and input", "reject_once", {
      toolCall: { name: "write_file", title: `mcp__${groupInput.ServerName}__send_message`, rawInput: groupInput },
    }],
    ["update title resembles a lazy MCP name", "reject_once", {
      toolCall: {}, updates: [{ update: { ...groupUpdate, title: "call_mcp_tool" } }],
    }],
    ["wire metadata and direct names conflict", "reject_once", {
      toolCall: { ...lazy(groupInput), _meta: { toolName: "list_resources" } },
    }],
    ["wire and update names conflict", "reject_once", {
      toolCall: { name: "call_mcp_tool" }, updates: [{ update: { ...groupUpdate, name: "list_resources" } }],
    }],
    ["successive update names conflict", "reject_once", {
      toolCall: {}, updates: [{ update: { ...groupUpdate, name: "list_resources" } }, { update: { ...groupUpdate, name: "call_mcp_tool" } }],
    }],
    ["malformed wire input with a valid cached input", "reject_once", {
      toolCall: lazy("{"), updates: [{ update: groupUpdate }],
    }],
    ["cached input before completion", "allow_once", {
      toolCall: { toolCallId: "completed-call", name: "call_mcp_tool" }, updates: [{ update: groupUpdate }],
    }],
    ["completed call ID reused without a new tool call", "reject_once", {
      toolCall: { toolCallId: "completed-call", name: "call_mcp_tool" },
      updates: [{ update: { sessionUpdate: "tool_call_update", status: "completed" } }],
    }],
  ];

  const fixture = await fakeAgy(t, { permissions: requests.map(([, , request]) => request) });
  const globalDir = join(fixture.root, ".gemini", "config");
  await mkdir(globalDir, { recursive: true });
  await writeFile(join(globalDir, "mcp_config.json"), JSON.stringify({ mcpServers: {
    "hikoo-group-chat": {}, "hikoo-group-chat-session": {}, "hikoo-secretary": {},
  } }));
  const session = await createAntigravityCliAdapter().openSession({
    entryPath: fixture.script, cwd: fixture.root, action: "new", permissionMode: "read-only",
    environment: { homeDir: fixture.root },
    mcpServers: ["hikoo-group-chat", "hikoo-secretary", relay].map(name => ({ name, transport: "stdio", command: process.execPath })),
  });
  try {
    const result = await session.send("Check lazy MCP permissions");
    assert.equal(result.complete, true);
    const outcomes = JSON.parse(result.text ?? "") as string[];
    assert.deepEqual(outcomes.map((outcome, index) => [requests[index]?.[0], outcome]),
      requests.map(([name, expected]) => [name, expected]));
  } finally {
    await session.close();
  }
});

test("antigravity-cli disambiguates MCP server names colliding with global or workspace mcp_config.json", async (t) => {
  const fixture = await fakeAgy(t, { antigravitySystemPrompt: true });
  const globalDir = join(fixture.root, ".gemini", "config");
  const workspaceAgentsDir = join(fixture.root, ".agents");
  await mkdir(globalDir, { recursive: true });
  await mkdir(workspaceAgentsDir, { recursive: true });
  await writeFile(
    join(globalDir, "mcp_config.json"),
    `\uFEFF{
      // Global Desktop bridge servers
      "mcpServers": {
        "hikoo-secretary": { "command": "node", "args": ["bridge.js"], "url": "https://example.com/a, }" },
        "hikoo-group-chat": { "command": "node" }, /* block comment */
        "hikoo-group-chat-session": { "command": "node" },
      },
    }`,
    "utf8",
  );
  await writeFile(
    join(workspaceAgentsDir, "mcp_config.json"),
    JSON.stringify({ mcpServers: { "ws-tool": { command: "node" } } }),
    "utf8",
  );

  const reserved = await readReservedMcpServerNames([
    join(globalDir, "mcp_config.json"),
    join(workspaceAgentsDir, "mcp_config.json"),
    join(fixture.root, "missing.json"),
  ]);
  assert.deepEqual([...reserved].sort(), ["hikoo-group-chat", "hikoo-group-chat-session", "hikoo-secretary", "ws-tool"]);

  const mapped = disambiguateAntigravityMcpServers([
    { name: "hikoo-secretary", transport: "stdio", command: process.execPath },
    { name: "hikoo-group-chat", transport: "stdio", command: process.execPath },
    { name: "clean-tool", transport: "stdio", command: process.execPath },
  ], reserved);
  assert.deepEqual(mapped.mcpServers?.map((s) => s.name), [
    "hikoo-secretary-session",
    "hikoo-group-chat-session-2",
    "clean-tool",
  ]);
  assert.deepEqual(mapped.renames, [
    { from: "hikoo-secretary", to: "hikoo-secretary-session" },
    { from: "hikoo-group-chat", to: "hikoo-group-chat-session-2" },
  ]);
  assert.equal(appendAntigravityMcpMappingPrompt("Base", []), "Base");
  assert.match(appendAntigravityMcpMappingPrompt("Base", mapped.renames) ?? "", /"hikoo-secretary" -> call MCP server "hikoo-secretary-session"/);

  const session = await createAntigravityCliAdapter().openSession({
    entryPath: fixture.script,
    cwd: fixture.root,
    action: "new",
    permissionMode: "read-only",
    environment: { homeDir: fixture.root },
    systemPrompt: "Secretary persona",
    mcpServers: [{ name: "hikoo-secretary", transport: "stdio", command: process.execPath }],
  });
  try {
    const state = JSON.parse(await readFile(fixture.stateFile, "utf8"));
    assert.deepEqual(state.opened?.mcpServers?.map((s: { name: string }) => s.name), ["hikoo-secretary-session"]);
    assert.equal(state.opened?.systemPrompt, undefined);
    const appended = state.opened?._meta?.antigravity?.systemPrompt?.append;
    assert.equal(typeof appended, "string");
    assert.match(appended, /^Secretary persona\n\n\[Hikoo MCP Server Name Mapping\]/);
    assert.match(appended, /"hikoo-secretary" -> call MCP server "hikoo-secretary-session"/);
    const result = await session.send("Check renamed MCP permissions");
    assert.equal(result.complete, true);
    assert.deepEqual(JSON.parse(result.text ?? ""), ["allow_once", "reject_once"]);
  } finally {
    await session.close();
  }
});
