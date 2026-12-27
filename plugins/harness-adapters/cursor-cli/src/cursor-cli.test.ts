import * as assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  createCursorCliAdapter,
  isSupportedCursorCliVersion,
  parseCursorCliVersion,
  parseCursorModels,
  resolveCursorLaunchModel,
} from "./index.js";

test("cursor-cli version parser, model aggregation, and launch model resolver work deterministically", () => {
  assert.equal(
    parseCursorCliVersion("Tip: You can start the Cursor CLI with `agent`.\n2026.03.11-6dfa30c\n"),
    "2026.03.11-6dfa30c",
  );
  assert.equal(parseCursorCliVersion("1.4.2"), "1.4.2");
  assert.equal(parseCursorCliVersion("claude 2.0.0"), null);
  assert.equal(isSupportedCursorCliVersion("2026.03.11-6dfa30c"), true);
  assert.equal(isSupportedCursorCliVersion("2024.12.01-abc"), false);
  const parsed = parseCursorModels([
    "Available models:",
    "  - \u001B[32mgpt-5\u001B[0m - GPT-5 (default, current)",
    "  - gpt-5-high - GPT-5 High",
    "  - gpt-5-low - GPT-5 Low",
    "  - gpt-5-high-fast - GPT-5 High Fast",
    "  - claude-4-sonnet-thinking - Claude Sonnet 4 (Thinking)",
    "  - claude-4-sonnet - Claude Sonnet 4",
    "  - o3-high - o3 High",
    "  - auto - Auto",
  ].join("\n"));
  assert.deepEqual(parsed, [
    { id: "gpt-5", label: "GPT-5", reasoningEfforts: ["low", "high"] },
    { id: "gpt-5-high-fast", label: "GPT-5 High Fast", reasoningEfforts: [] },
    { id: "claude-4-sonnet", label: "Claude Sonnet 4", reasoningEfforts: ["thinking"] },
    { id: "o3-high", label: "o3 High", reasoningEfforts: [] },
    { id: "auto", label: "Auto", reasoningEfforts: [] },
  ]);

  // Orphan suffix chains and case-mismatched suffixes must stay verbatim and never fold into unrecoverable IDs.
  const edgeRawIds = [
    "gpt-5.2-high",
    "gpt-5.2-high-fast",
    "gpt-5.2-fast",
    "gpt-5.2-fast-high",
    "Mix-v2",
    "Mix-v2-HIGH",
  ];
  const edgeParsed = parseCursorModels(edgeRawIds.map((id) => `- ${id}`).join("\n"));
  assert.deepEqual(edgeParsed, edgeRawIds.map((id) => ({ id, reasoningEfforts: [] })));

  // Round-trip invariant: every folded (id, effort) and default selection resolves verbatim to an original catalog ID.
  const rawCatalogIds = new Set([
    "gpt-5",
    "gpt-5-high",
    "gpt-5-low",
    "gpt-5-high-fast",
    "claude-4-sonnet-thinking",
    "claude-4-sonnet",
    "o3-high",
    "auto",
  ]);
  for (const item of parsed) {
    assert.ok(rawCatalogIds.has(resolveCursorLaunchModel(item.id, undefined)!), item.id);
    for (const effort of item.reasoningEfforts ?? []) {
      assert.ok(rawCatalogIds.has(resolveCursorLaunchModel(item.id, effort)!), `${item.id}:${effort}`);
    }
  }
  for (const item of edgeParsed) {
    assert.equal(resolveCursorLaunchModel(item.id, undefined), item.id);
    assert.equal(resolveCursorLaunchModel(item.id, "default"), item.id);
  }

  assert.equal(resolveCursorLaunchModel(undefined, "high"), undefined);
  assert.equal(resolveCursorLaunchModel("   ", "high"), undefined);
  assert.equal(resolveCursorLaunchModel("claude-4-sonnet", undefined), "claude-4-sonnet");
  assert.equal(resolveCursorLaunchModel("claude-4-sonnet", "default"), "claude-4-sonnet");
  assert.equal(resolveCursorLaunchModel("claude-4-sonnet-thinking", undefined), "claude-4-sonnet-thinking");
  assert.equal(resolveCursorLaunchModel("claude-4-sonnet", "thinking"), "claude-4-sonnet-thinking");
  assert.equal(resolveCursorLaunchModel("gpt-5.2", "high"), "gpt-5.2-high");
  assert.equal(resolveCursorLaunchModel("gpt-5.2-high", "high"), "gpt-5.2-high");
  assert.equal(resolveCursorLaunchModel("gpt-5.2-low", "xhigh"), "gpt-5.2-xhigh");
});

test("cursor-cli probe, models list, and ACP session work end to end", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "cursor-cli-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const coreUrl = import.meta.resolve("@hikoo-core/ai-tide-core");
  const acpHelperUrl = new URL("../../test/acp.mjs", import.meta.url).href;
  const fakeBin = join(root, "fake-cursor-agent.mjs");
  const appliedModelFile = join(root, "applied-model.txt");
  await writeFile(
    fakeBin,
    `#!${process.execPath}
import { writeFileSync } from "node:fs";
import { serveAcp } from ${JSON.stringify(acpHelperUrl)};
const args = process.argv.slice(2);
if (args[0] === "models") {
  console.log("Available models:\\n- auto - Auto (default)\\n- sonnet-4 - Claude Sonnet 4\\n- sonnet-4-thinking - Claude Sonnet 4 (Thinking)\\n- gpt-5.2-high\\n- gpt-5.2-high-fast\\n- Mix-v2\\n- Mix-v2-HIGH");
  process.exit(0);
}
const { peer, on, prompt } = await serveAcp(${JSON.stringify(coreUrl)}, {
  version: "2026.03.11-6dfa30c",
  help: "Usage: agent acp [options]\\nStart the Cursor Agent as an ACP (Agent Client Protocol) server\\n",
});
on("new", () => ({
  sessionId: "cur-sess-1",
  configOptions: [{ id: "model", currentValue: "auto", options: [
    { value: "auto", name: "Auto" },
    { value: "sonnet-4", name: "Claude Sonnet 4" },
    { value: "sonnet-4-thinking", name: "Claude Sonnet 4 (Thinking)" },
    { value: "gpt-5.2-high-fast", name: "GPT 5.2 High Fast" },
    { value: "Mix-v2-HIGH", name: "Mix v2 HIGH" },
  ] }],
}));
peer.onRequest("session/set_config_option", ({ configId, value }) => {
  if (configId === "model") writeFileSync(${JSON.stringify(appliedModelFile)}, String(value));
  return { configOptions: [] };
});
prompt(() => "cursor acp reply");
`,
    { mode: 0o755 },
  );
  await chmod(fakeBin, 0o755);

  const adapter = createCursorCliAdapter();
  assert.equal(adapter.capabilities.releaseTier, "ga");
  const probed = await adapter.probe(fakeBin);
  assert.equal(probed.available, true);
  assert.equal(probed.version, "2026.03.11-6dfa30c");

  const listed = await adapter.listModels({ entryPath: fakeBin });
  assert.deepEqual(listed, {
    grouping: "none",
    source: "cli",
    models: [
      { id: "auto", label: "Auto", reasoningEfforts: [] },
      { id: "sonnet-4", label: "Claude Sonnet 4", reasoningEfforts: ["thinking"] },
      { id: "gpt-5.2-high", reasoningEfforts: [] },
      { id: "gpt-5.2-high-fast", reasoningEfforts: [] },
      { id: "Mix-v2", reasoningEfforts: [] },
      { id: "Mix-v2-HIGH", reasoningEfforts: [] },
    ],
  });

  const loc = await adapter.resolveLocation({ installation: probed, identityProfileDir: join(root, "profile-a") });
  const tui = await adapter.prepareTuiLaunch({
    options: {
      entryPath: fakeBin,
      cwd: root,
      action: "new",
      model: "sonnet-4",
      reasoningEffort: "thinking",
      environment: loc.environment,
    },
  });
  await tui.cleanup?.();
  assert.deepEqual(tui.args, ["--model", "sonnet-4-thinking"]);

  for (const rawId of ["gpt-5.2-high-fast", "Mix-v2-HIGH"] as const) {
    const edgeTui = await adapter.prepareTuiLaunch({
      options: { entryPath: fakeBin, cwd: root, action: "new", model: rawId, environment: loc.environment },
    });
    await edgeTui.cleanup?.();
    assert.deepEqual(edgeTui.args, ["--model", rawId]);
  }

  const session = await adapter.openSession({
    entryPath: fakeBin,
    cwd: root,
    action: "new",
    model: "sonnet-4",
    reasoningEffort: "thinking",
    environment: loc.environment,
  });
  assert.equal(await readFile(appliedModelFile, "utf8"), "sonnet-4-thinking");
  assert.equal(await session.fileSize?.(), 0);
  const turn = await session.send("hi cursor");
  assert.ok((await session.fileSize?.())! > 0);
  await session.close();
  assert.equal(await session.fileSize?.(), null);
  assert.equal(turn.complete, true);
  assert.equal(turn.text, "cursor acp reply");
  await session.close();
});

test("W5-31 Cursor rejects absent explicit variants before sending and still accepts auto", async t => {
  const cwd = await mkdtemp(join(tmpdir(), "cursor-options-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const entryPath = join(cwd, "cursor.mjs"), log = join(cwd, "prompt.txt");
  await writeFile(entryPath, `#!${process.execPath}
import { appendFileSync } from "node:fs";
import { serveAcp, configOption } from ${JSON.stringify(new URL("../../test/acp.mjs", import.meta.url).href)};
const { on, prompt } = await serveAcp(${JSON.stringify(import.meta.resolve("@hikoo-core/ai-tide-core"))});
on("new", () => ({ sessionId: "cur", ...configOption("model", "auto", ["auto", "sonnet"]) }));
prompt(() => { appendFileSync(${JSON.stringify(log)}, "sent"); return "ok"; });
`, { mode: 0o755 });
  const adapter = createCursorCliAdapter();
  const options = { entryPath, cwd, action: "new" as const, environment: { homeDir: cwd } };
  await assert.rejects(async () => {
    const session = await adapter.openSession({ ...options, model: "sonnet", reasoningEffort: "thinking" });
    try { await session.send("test"); } finally { await session.close(); }
  }, { code: "FAILED_PRECONDITION", message: /refresh.*model/i });
  await assert.rejects(readFile(log), { code: "ENOENT" });
  for (const model of [undefined, "auto"]) {
    const session = await adapter.openSession({ ...options, model, reasoningEffort: "thinking" });
    try { assert.equal((await session.send("test")).servedModel, "auto"); } finally { await session.close(); }
  }
  assert.equal(await readFile(log, "utf8"), "sentsent");
});
