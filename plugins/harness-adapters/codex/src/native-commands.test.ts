import * as assert from "node:assert/strict";
import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { CodexAdapter } from "./index.js";
import { appServer, temporary } from "./test/fixture.js";

test("Codex discovers scoped skills and prompts and sends expanded native inputs through app-server", async t => {
  const root = await temporary(t), cwd = join(root, "work"), homeDir = join(root, "identity");
  const project = join(cwd, ".codex", "prompts"), profile = join(homeDir, "prompts");
  const skillPath = join(cwd, ".agents", "skills", "repo-check", "SKILL.md");
  const requests = join(root, "turns.jsonl");
  await Promise.all([project, profile].map(dir => mkdir(dir, { recursive: true })));
  await Promise.all([
    writeFile(join(project, "inspect.md"), '---\ndescription: Inspect a file\nargument-hint: FILE="file"\n---\nInspect $FILE.'),
    writeFile(join(profile, "inspect.md"), "Shadowed identity prompt"),
    writeFile(join(profile, "explain.md"), "First $1; all $ARGUMENTS; literal $$2"),
    writeFile(join(root, "outside.md"), "Outside the workspace and profile"),
  ]);
  await symlink(join(root, "outside.md"), join(project, "escape.md"));
  const entryPath = await appServer(root, `
read(request => {
  const { method, params } = request;
  if (method === "thread/start" || method === "thread/resume") return reply(request, { thread: { id: "thr-fixture" } });
  if (method === "skills/list") return reply(request, { data: [
    { cwd: "/unrelated", skills: [{ name: "foreign", path: "/unrelated/foreign/SKILL.md", enabled: true }] },
    { cwd: params.cwds[0], skills: [
      { name: "actual-check", description: "Check the repo", path: ${JSON.stringify(skillPath)}, enabled: true },
      { name: "disabled", path: "/disabled/SKILL.md", enabled: false }
    ] }
  ] });
  if (method === "turn/start") {
    fs.appendFileSync(${JSON.stringify(requests)}, JSON.stringify(params.input) + "\\n");
    reply(request, { turn: { id: "turn-fixture", status: "completed" } });
  }
});
`);
  const session = await new CodexAdapter().openSession({ entryPath, cwd, action: "new", environment: { homeDir } });
  try {
    const commands = (await session.status()).availableCommands!;
    assert.deepEqual(new Set(commands.map(command => command.name)), new Set(["skill:repo-check", "prompts:inspect", "prompts:explain"]));
    assert.equal(commands.find(command => command.name === "prompts:inspect")?.description, "Inspect a file");
    assert.equal(commands.find(command => command.name === "prompts:inspect")?.argHint, 'FILE="file"');
    await assert.rejects(session.invokeCommand!("skill:disabled"), { code: "NOT_SUPPORTED" });
    await assert.rejects(session.invokeCommand!("prompts:escape"), { code: "NOT_SUPPORTED" });
    await assert.rejects(session.invokeCommand!("prompts:inspect"), { code: "INVALID_ARGUMENT" });
    assert.equal((await session.invokeCommand!("skill:repo-check", "focus on tests")).complete, true);
    assert.equal((await session.invokeCommand!("prompts:inspect", 'FILE="source file.ts"')).complete, true);
    assert.equal((await session.invokeCommand!("prompts:explain", '"source file.ts" details')).complete, true);
    await rm(join(profile, "explain.md"));
    await assert.rejects(session.invokeCommand!("prompts:explain"), { code: "NOT_SUPPORTED" });
    assert.deepEqual((await readFile(requests, "utf8")).trim().split("\n").map(line => JSON.parse(line)), [
      [{ type: "text", text: "$actual-check focus on tests" }, { type: "skill", name: "actual-check", path: skillPath }],
      [{ type: "text", text: "Inspect source file.ts." }],
      [{ type: "text", text: "First source file.ts; all source file.ts details; literal $$2" }],
    ]);
  } finally { await session.close(); }
});
