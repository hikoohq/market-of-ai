import { strict as assert } from "node:assert";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CLAUDE_DISALLOWED_SCHEDULE_TOOLS, createClaudeCodeAdapter, mergeDisallowedToolsArgs } from "./index.js";

const scheduleDenyList = "CronCreate,CronList,CronDelete,ScheduleWakeup";
const disallowedTools = (args: string[]) => args.flatMap((arg, index) =>
  arg === "--disallowedTools" ? [args[index + 1]] : []);

test("Claude launch plans deny scheduling tools and retain tool-free behavior on new sessions and resume", async t => {
  const root = await mkdtemp(join(tmpdir(), "claude-options-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const adapter = createClaudeCodeAdapter();
  const options = { action: "new" as const, entryPath: process.execPath, cwd: root, environment: { configDir: root } };
  const ordinary = (await adapter.prepareLaunch(options)).args;
  assert.equal(adapter.capabilities.toolFreeSessions, true);
  assert.deepEqual(disallowedTools(ordinary), [scheduleDenyList]);
  assert.equal(ordinary.includes("--tools"), false);
  assert.equal(ordinary.includes("--safe-mode"), false);
  assert.equal(ordinary[ordinary.indexOf("--setting-sources") + 1], "user,project,local");
  const { args: resumed } = await adapter.prepareLaunch({ ...options, action: "resume", nativeSessionId: "fixture" });
  assert.deepEqual(disallowedTools(resumed), [scheduleDenyList]);
  for (const [permissionMode, expected] of [
    ["read-only", "plan"], ["edits", "acceptEdits"], ["full-access", "bypassPermissions"],
  ] as const) {
    const { args } = await adapter.prepareLaunch({ ...options, permissionMode });
    assert.equal(args[args.indexOf("--permission-mode") + 1], expected);
  }
  for (const action of ["new", "resume"] as const) {
    const { args } = await adapter.prepareLaunch({ ...options, action, nativeSessionId: "fixture",
      omitTools: true, permissionMode: "full-access", extraDirs: [join(root, "sibling")] });
    for (const key of ["--tools", "--setting-sources"]) assert.equal(args[args.indexOf(key) + 1], "");
    for (const key of ["--safe-mode", "--disable-slash-commands", "--strict-mcp-config", "--no-chrome"]) assert.ok(args.includes(key));
    assert.deepEqual(disallowedTools(args), ["mcp__*"]);
    assert.equal(args.includes("--permission-mode"), false);
    assert.equal(args.includes("--add-dir"), false);
  }
  await assert.rejects(adapter.prepareLaunch({ ...options, omitTools: true,
    skills: [{ name: "unexpected", dirPath: root }] }), /cannot mount/);
  await assert.rejects(adapter.openSession({ ...options, omitTools: true,
    mcpServers: [{ name: "unexpected", transport: "stdio", command: process.execPath }] }), /cannot mount/);
});

test("Claude merges existing deny rules and the schedule deny list into one flag", () => {
  const args = ["--verbose", "--disallowedTools", "Write,CronList,Write", "--model", "sonnet",
    "--disallowedTools", "mcp__partner__*", "CronDelete"];
  mergeDisallowedToolsArgs(args, CLAUDE_DISALLOWED_SCHEDULE_TOOLS);
  assert.equal(disallowedTools(args).length, 1);
  assert.deepEqual(disallowedTools(args)[0].split(",").sort(),
    [...scheduleDenyList.split(","), "Write", "mcp__partner__*"].sort());
  assert.deepEqual(args.filter((arg, index) => arg !== "--disallowedTools" && args[index - 1] !== "--disallowedTools"),
    ["--verbose", "--model", "sonnet"]);
});

test("Claude openSession passes the deny list to the launched process", { timeout: 8_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "claude-deny-list-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const entryPath = join(root, "claude.cjs");
  await writeFile(entryPath, `
const { createInterface } = require("node:readline");
createInterface({ input: process.stdin }).on("line", line => {
  const { uuid } = JSON.parse(line);
  console.log(JSON.stringify({ type: "result", subtype: "success", user_message_uuids: [uuid],
    result: JSON.stringify(process.argv.slice(2)) }));
});
`);
  const adapter = createClaudeCodeAdapter();
  for (const omitTools of [false, true]) {
    const session = await adapter.openSession({
      action: "new", cwd: root, entryPath, omitTools,
      environment: { configDir: root, env: { HIKOO_SANDBOX_EXEC: process.execPath } },
    });
    try {
      const turn = await session.send("Report launch arguments.");
      assert.deepEqual(disallowedTools(JSON.parse(turn.text ?? "[]")), [omitTools ? "mcp__*" : scheduleDenyList]);
    } finally {
      await session.close();
    }
  }
});
