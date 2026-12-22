import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const factoryNames = {
  aider: "createAiderAdapter", "amp-cli": "createAmpCliAdapter", "auggie-cli": "createAuggieCliAdapter",
  "cline-cli": "createClineCliAdapter", "copilot-cli": "createCopilotCliAdapter", "cursor-cli": "createCursorCliAdapter",
  "droid-cli": "createDroidCliAdapter", "gemini-cli": "createGeminiCliAdapter", "goose-cli": "createGooseCliAdapter",
  "grok-cli": "createGrokAdapter", "kiro-cli": "createKiroCliAdapter", kimi: "createKimiAdapter",
  "minimax-code": "createMiniMaxCodeAdapter", opencode: "createOpenCodeAdapter", "openhands-cli": "createOpenHandsCliAdapter",
  "pi-cli": "createPiCliAdapter", qoder: "createQoderAdapter", "qoder-cn": "createQoderCnAdapter", trae: "createTraeAdapter",
  "trae-cn": "createTraeAdapter", "vibe-cli": "createVibeCliAdapter", zcode: "createZcodeAdapter",
};
const withEdits = new Set(["cursor-cli", "gemini-cli", "goose-cli", "opencode", "qoder", "qoder-cn", "trae", "trae-cn"]);
const withReadOnlyOnly = new Set(["amp-cli", "pi-cli"]);
const adapterRoot = new URL("../", import.meta.url);
const createAdapter = async name => (await import(new URL(`${name}/dist/index.js`, adapterRoot)))[factoryNames[name]]();
const hostMcp = { name: "hikoo-group-chat", transport: "stdio", command: process.execPath };
const otherMcp = { ...hostMcp, name: "unrelated" };

test("edge CLI permission capabilities match their manifests", async () => {
  for (const name of Object.keys(factoryNames)) {
    const adapter = await createAdapter(name);
    const { adapterInfo } = JSON.parse(await readFile(new URL(`${name}/plugin.json`, adapterRoot), "utf8"));
    const modes = ["read-only", ...(withEdits.has(name) ? ["edits"] : []), ...(withReadOnlyOnly.has(name) ? [] : ["full-access"])];
    assert.deepEqual(adapter.capabilities.permissionModes, modes, name);
    assert.deepEqual(adapterInfo.capabilities.permissionModes, modes, name);
  }
});

async function launchIn(t, program = "") {
  const cwd = await mkdtemp(join(tmpdir(), "market-permissions-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const entryPath = join(cwd, "cli-fixture");
  await writeFile(entryPath, `#!${process.execPath}\n${program}`, { mode: 0o755 });
  return { entryPath, cwd, action: "new", environment: { homeDir: join(cwd, "home"), configDir: join(cwd, "config"),
    dataDir: join(cwd, "data"), tempDir: join(cwd, "tmp"), env: { GOOSE_PATH_ROOT: join(cwd, "goose") } } };
}

const acpFixture = `
  (async () => {
    if (process.argv[2] === "session" && process.argv[3] === "export") {
      console.log(JSON.stringify({ info: { id: process.argv[4] }, messages: [] }));
      return;
    }
    const { serveAcp } = await import(${JSON.stringify(new URL("./acp.mjs", import.meta.url).href)});
    const { peer, on, prompt } = await serveAcp(${JSON.stringify(new URL("../dsh/node_modules/@hikoo-core/ai-tide-core/dist/index.js", import.meta.url).href)}, { version: "2.3.2" });
    on("new", () => ({ sessionId: "ses_fixture", configOptions: [] }));
    prompt(async sessionId => {
      const ask = (kind, options) => peer.call("session/request_permission", { sessionId,
        toolCall: { toolCallId: "fixture", kind }, options: options.map(kind => ({ optionId: kind, kind })) });
      const permanent = ["allow_always", "reject_always"];
      const choices = [...permanent, "allow_once", "reject_once"];
      return JSON.stringify({ shell: (await ask("execute", choices)).outcome, edit: (await ask("edit", choices)).outcome,
        permanent: (await ask("execute", permanent)).outcome });
    });
  })().catch(error => { console.error(error); process.exitCode = 1; });
`;

for (const name of Object.keys(factoryNames).filter(name => !["aider", "amp-cli", "pi-cli", "zcode"].includes(name))) {
  test(`${name} applies session-scoped ACP permission choices`, { timeout: 10_000 }, async t => {
    const adapter = await createAdapter(name), options = await launchIn(t, acpFixture);
    for (const permissionMode of ["read-only", "full-access", ...(withEdits.has(name) ? ["edits"] : [])]) {
      const session = await adapter.openSession({ ...options, permissionMode });
      try {
        const result = await session.send("verify policy");
        assert.equal(result.complete, true);
        const { shell, edit, permanent } = JSON.parse(result.text);
        assert.deepEqual(shell, { outcome: "selected", optionId: permissionMode === "full-access" ? "allow_once" : "reject_once" });
        assert.deepEqual(edit, { outcome: "selected", optionId: permissionMode === "read-only" ? "reject_once" : "allow_once" });
        assert.deepEqual(permanent, { outcome: "cancelled" });
      } finally {
        await session.close();
      }
    }
  });
}

const mappings = {
  aider: { "read-only": ["--chat-mode", "ask"], "full-access": ["--yes-always"] },
  "cline-cli": { "full-access": ["--yolo"] },
  "copilot-cli": { "full-access": ["--allow-all-tools"] },
  "cursor-cli": { "read-only": ["--mode", "plan"], "full-access": ["--yolo"] },
  "gemini-cli": { "read-only": ["--approval-mode", "plan"], edits: ["--approval-mode", "auto_edit"], "full-access": ["--approval-mode", "yolo"] },
  "goose-cli": { "read-only": "chat", edits: "smart_approve", "full-access": "auto" },
  kimi: { "read-only": ["--plan"], "full-access": ["--yolo"] },
  "openhands-cli": { "full-access": ["--always-approve"] },
  "pi-cli": { "read-only": ["--tools", "read,grep,find,ls"] },
  ...Object.fromEntries(["qoder", "qoder-cn"].map(name => [name, { "read-only": ["--permission-mode", "plan"],
    edits: ["--permission-mode", "accept_edits"], "full-access": ["--permission-mode", "bypass_permissions"] }])),
  ...Object.fromEntries(["trae", "trae-cn"].map(name => [name, { "read-only": ["--sandbox", "read-only"],
    edits: ["--sandbox", "workspace-write"], "full-access": ["--sandbox", "danger-full-access"] }])),
};

test("native CLI permission flags and environment are scoped to the selected launch", async t => {
  const options = await launchIn(t);
  for (const [name, modes] of Object.entries(mappings)) {
    const adapter = await createAdapter(name);
    const inherited = await adapter.prepareLaunch(options);
    for (const [permissionMode, expected] of Object.entries(modes)) {
      const selected = await adapter.prepareLaunch({ ...options, permissionMode });
      if (typeof expected === "string") {
        assert.equal(selected.env.GOOSE_MODE, expected, name);
        assert.notEqual(inherited.env.GOOSE_MODE, expected, name);
      } else {
        const index = selected.args.indexOf(expected[0]);
        assert.notEqual(index, -1, name);
        assert.deepEqual(selected.args.slice(index, index + expected.length), expected, name);
        assert.ok(!inherited.args.includes(expected[0]), name);
      }
      const restricted = await adapter.prepareLaunch({ ...options, omitTools: true, permissionMode });
      assert.deepEqual(restricted.args, inherited.args, name);
      assert.deepEqual(restricted.env, inherited.env, name);
    }
  }
});

test("OpenCode permissions are written to the child config environment and leave profile settings untouched", async t => {
  const options = await launchIn(t, 'console.log("2.3.2");');
  const adapter = await createAdapter("opencode");
  const config = join(options.environment.configDir, "opencode");
  await mkdir(config, { recursive: true });
  const configFile = join(config, "opencode.json");
  const original = '{"permission":{"bash":"ask"}}\n';
  await writeFile(configFile, original);
  const plan = await adapter.prepareLaunch({ ...options, permissionMode: "edits", mcpServers: [hostMcp, otherMcp], environment: { ...options.environment,
    env: { OPENCODE_CONFIG_CONTENT: '{"theme":"fixture"}' } } });
  const childConfig = JSON.parse(plan.env.OPENCODE_CONFIG_CONTENT);
  assert.equal(childConfig.theme, "fixture");
  assert.deepEqual(childConfig.permissions[0], { action: "*", resource: "*", effect: "deny" });
  assert.deepEqual(childConfig.permissions.slice(-2), [
    { action: "edit", resource: "*", effect: "allow" },
    { action: "hikoo-group-chat_*", resource: "*", effect: "allow" },
  ]);
  assert.ok(!childConfig.permissions.some(({ action }) => action === "unrelated_*" || action === "hikoo-secretary_*"));
  assert.equal(await readFile(configFile, "utf8"), original);

  const { openCodeV1Permission } = await import("../opencode/dist/launch.js");
  assert.deepEqual(openCodeV1Permission({ ...options, permissionMode: "read-only", mcpServers: [hostMcp, otherMcp] }),
    { "*": "deny", read: "allow", glob: "allow", grep: "allow", list: "allow", "hikoo-group-chat_*": "allow" });
});

test("Amp reads temporary per-session read-only settings and removes them on close", async t => {
  const options = await launchIn(t, `
    const fs = require("node:fs");
    const file = process.argv[process.argv.indexOf("--settings-file") + 1];
    const config = JSON.parse(fs.readFileSync(file, "utf8"));
    console.log(JSON.stringify({ type: "result", result: JSON.stringify({ file, config }) }));
  `);
  const adapter = await createAdapter("amp-cli");
  const profile = join(options.environment.configDir, "amp");
  await mkdir(profile, { recursive: true });
  const existing = join(profile, "settings.json"), original = '{"amp.showCosts":true}\n';
  await writeFile(existing, original);
  const session = await adapter.openSession({ ...options, permissionMode: "read-only", mcpServers: [hostMcp, otherMcp] });
  t.after(() => session.close());
  const { file, config } = JSON.parse((await session.send("read")).text);
  assert.ok(file.startsWith(options.environment.tempDir + "/"));
  assert.equal(config["amp.dangerouslyAllowAll"], false);
  assert.deepEqual(config["amp.permissions"], [
    ...["Read", "grep", "glob", "mcp__hikoo-group-chat__*"].map(tool => ({ tool, action: "allow" })),
    { tool: "*", action: "reject" },
  ]);
  await session.close();
  await assert.rejects(access(file), { code: "ENOENT" });
  assert.equal(await readFile(existing, "utf8"), original);
});

for (const [name, installedName] of [["opencode", "hikoo-group-chat_send_message"], ["kimi", "mcp__hikoo-group-chat__send_message"]]) {
  test(`${name} approves a tracked MCP tool only when its server is configured for that session`, { timeout: 10_000 }, async t => {
    const options = await launchIn(t, `
      (async () => {
        if (process.argv[2] === "session" && process.argv[3] === "export") {
          console.log(JSON.stringify({ info: { id: process.argv[4] }, messages: [] }));
          return;
        }
        const { serveAcp } = await import(${JSON.stringify(new URL("./acp.mjs", import.meta.url).href)});
        const { peer, on, update, prompt } = await serveAcp(${JSON.stringify(new URL("../dsh/node_modules/@hikoo-core/ai-tide-core/dist/index.js", import.meta.url).href)}, { version: "2.3.2" });
        on("new", () => ({ sessionId: "ses_fixture", configOptions: [] }));
        let turn = 0;
        prompt(async sessionId => {
          const ask = (toolCallId, name) => peer.call("session/request_permission", { sessionId,
            toolCall: { toolCallId, kind: "other", ...(name && { name }) },
            options: ["allow_once", "reject_once"].map(kind => ({ optionId: kind, kind })) }).then(reply => reply.outcome.optionId);
          if (!turn++) update(sessionId, { sessionUpdate: "tool_call", toolCallId: "tracked", title: ${JSON.stringify(installedName)} });
          return JSON.stringify({
            tracked: await ask("tracked"),
            unmounted: await ask("absent", "mcp__hikoo-relay__send_message"),
            unrelated: await ask("ordinary", "run_command"),
          });
        });
      })().catch(error => { console.error(error); process.exitCode = 1; });
    `);
    const adapter = await createAdapter(name);
    for (const mcpServers of [[hostMcp], []]) {
      const session = await adapter.openSession({ ...options, permissionMode: "read-only", mcpServers });
      try {
        const first = await session.send("first");
        assert.deepEqual(JSON.parse(first.text), {
          tracked: mcpServers.length ? "allow_once" : "reject_once", unmounted: "reject_once", unrelated: "reject_once",
        });
        assert.deepEqual(JSON.parse((await session.send("second")).text),
          { tracked: "reject_once", unmounted: "reject_once", unrelated: "reject_once" });
      } finally {
        await session.close();
      }
    }
  });
}

test("Kimi Daimon clears the installation's permission modes while standalone retains them", async t => {
  const options = await launchIn(t, 'console.log("Kimi CLI 2.3.2");');
  const daimon = join(options.cwd, "daimon");
  await writeFile(daimon, `#!${process.execPath}\nconsole.log("Kimi Daimon 2.3.2");`, { mode: 0o755 });
  const { mergeHarnessCapabilities } = await import("../kimi/node_modules/@hikoo-core/ai-law-contracts/dist/index.js");
  const adapter = await createAdapter("kimi");
  const cli = await adapter.probe(options.entryPath);
  const managed = await adapter.probe(daimon);
  await rm(daimon);
  const missing = await adapter.probe(daimon);
  assert.ok(cli.available && managed.available && !missing.available);
  assert.deepEqual(mergeHarnessCapabilities(adapter.capabilities, cli.capabilities).permissionModes, ["read-only", "full-access"]);
  assert.deepEqual(mergeHarnessCapabilities(adapter.capabilities, managed.capabilities).permissionModes, []);
  assert.deepEqual(mergeHarnessCapabilities(adapter.capabilities, missing.capabilities).permissionModes, []);
});
