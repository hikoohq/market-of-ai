import * as assert from "node:assert/strict";
import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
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

for (const startupTimesOut of [false, true]) {
  test(startupTimesOut ? "disconnected Codex retries timed-out skill discovery once" : "idle Codex only starts a skill reader when inputs change", async t => {
    const root = await temporary(t), cwd = join(root, "work"), homeDir = join(root, "profile");
    const wire = join(root, "skills.log"), skillPath = join(cwd, ".agents", "skills", "ready", "SKILL.md");
    await Promise.all([mkdir(dirname(skillPath), { recursive: true }), mkdir(homeDir)]);
    await writeFile(skillPath, "Ready skill");
    const entryPath = await appServer(root, `
const wire = ${JSON.stringify(wire)};
fs.appendFileSync(wire, "spawn\\n");
read(request => {
  if (request.method === "thread/start") return reply(request, { thread: { id: "thr-idle" } });
  if (request.method === "turn/start") return reply(request, { turn: { id: "turn-idle", status: "completed" } });
  if (request.method !== "skills/list") return;
  fs.appendFileSync(wire, "skills/list\\n");
  if (${startupTimesOut}) return;
  reply(request, { data: [{ cwd: request.params.cwds[0], skills: [
    { name: "ready", path: ${JSON.stringify(skillPath)}, enabled: true }
  ] }] });
});
`, { replyWithEmptySkills: false });
    const calls = async () => (await readFile(wire, "utf8")).trimEnd().split("\n");
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const session = await new CodexAdapter().openSession({ entryPath, cwd, action: "new", environment: { homeDir } });
    try {
      if (!startupTimesOut) {
        t.mock.timers.tick(5_001);
        await session.status();
        assert.deepEqual(await calls(), ["spawn", "skills/list", "skills/list"]);
      }
      assert.equal((await session.send("leave the thread idle")).complete, true);
      const before = await calls();
      if (!startupTimesOut) {
        const skills = dirname(dirname(skillPath));
        for (const directory of [join(skills, ".git", "ignored"), join(skills, "node_modules", "ignored"),
          join(skills, "one", "two", "three", "four", "five")]) {
          await mkdir(directory, { recursive: true });
          await writeFile(join(directory, "SKILL.md"), "Ignored skill");
        }
      }
      for (const elapsed of [5_001, 15_000, 15_000]) {
        t.mock.timers.tick(elapsed);
        const statuses = await Promise.all([session.status(), session.status()]);
        for (const status of statuses) {
          assert.equal(status.state, "idle");
          assert.deepEqual(status.availableCommands?.map(({ name }) => name), startupTimesOut ? [] : ["skill:ready"]);
        }
      }
      assert.deepEqual(await calls(), startupTimesOut ? [...before, "spawn", "skills/list"] : before);

      if (!startupTimesOut) {
        await writeFile(join(homeDir, "config.toml"), "");
        t.mock.timers.tick(15_000);
        await Promise.all([session.status(), session.status()]);
        t.mock.timers.tick(15_000);
        await session.status();
        assert.deepEqual(await calls(), [...before, "spawn", "skills/list"]);
      }
    } finally { await session.close(); }
  });
}

test("idle Codex retries a failed app-server launch for the same skill inputs", async t => {
  const root = await temporary(t), cwd = join(root, "work"), homeDir = join(root, "profile");
  const skillPath = join(cwd, ".agents", "skills", "one", "two", "three", "retry", "SKILL.md");
  const failOnce = join(root, "fail-once"), wire = join(root, "skills.log");
  await Promise.all([mkdir(cwd), mkdir(homeDir)]);
  const entryPath = await appServer(root, `
const failOnce = ${JSON.stringify(failOnce)}, wire = ${JSON.stringify(wire)}, skillPath = ${JSON.stringify(skillPath)};
fs.appendFileSync(wire, "spawn\\n");
if (fs.existsSync(failOnce)) {
  fs.unlinkSync(failOnce);
  process.exit(1);
}
read(request => {
  if (request.method === "thread/start") return reply(request, { thread: { id: "thr-retry" } });
  if (request.method === "turn/start") return reply(request, { turn: { id: "turn-retry", status: "completed" } });
  if (request.method !== "skills/list") return;
  fs.appendFileSync(wire, "skills/list\\n");
  reply(request, { data: [{ cwd: request.params.cwds[0], skills: fs.existsSync(skillPath)
    ? [{ name: "retry", path: skillPath, enabled: true }] : [] }] });
});
`);
  const calls = async () => (await readFile(wire, "utf8")).trimEnd().split("\n");
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const session = await new CodexAdapter().openSession({ entryPath, cwd, action: "new", environment: { homeDir } });
  try {
    assert.equal((await session.send("leave the thread idle")).complete, true);
    const before = await calls();
    assert.deepEqual(before, ["spawn", "skills/list"]);
    await mkdir(dirname(skillPath), { recursive: true });
    await writeFile(skillPath, "New skill at depth four");
    await writeFile(failOnce, "");

    t.mock.timers.tick(5_001);
    assert.deepEqual((await session.status()).availableCommands, []);
    assert.deepEqual(await calls(), [...before, "spawn"]);

    t.mock.timers.tick(15_000);
    assert.deepEqual((await session.status()).availableCommands?.map(({ name }) => name), ["skill:retry"]);
    t.mock.timers.tick(15_000);
    await session.status();
    assert.deepEqual(await calls(), [...before, "spawn", "spawn", "skills/list"]);
  } finally { await session.close(); }
});
