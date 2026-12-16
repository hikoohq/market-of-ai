import assert from "node:assert/strict";
import { mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { ChaseRuntime } from "../../../../vortex-of-ai/packages/ai-chase-runtime/dist/index.js";
import { CodexAdapter } from "../codex/dist/index.js";
import { appServer, temporary } from "../codex/dist/test/fixture.js";

test("Chase qualifies Codex skills after startup discovery times out and refreshes their availability", { timeout: 15_000 }, async t => {
  const root = await realpath(await temporary(t));
  const cwd = join(root, "work"), homeDir = join(root, "profile");
  const wire = join(root, "requests.jsonl");
  const ready = join(cwd, ".agents", "skills", "ready", "SKILL.md");
  const added = join(cwd, ".agents", "skills", "added", "SKILL.md");
  const prompt = join(cwd, ".codex", "prompts", "fresh.md");
  await Promise.all([ready, added, prompt].map(file => mkdir(dirname(file), { recursive: true })));
  await Promise.all([writeFile(ready, "Ready skill"), writeFile(wire, "")]);

  const entryPath = await appServer(root, `
const wire = ${JSON.stringify(wire)};
const skillPaths = ${JSON.stringify({ ready, added })};
read(request => {
  const { method, params } = request;
  if (!["thread/start", "thread/resume", "skills/list", "turn/start"].includes(method)) return;
  const firstList = method === "skills/list" && !fs.readFileSync(wire, "utf8").includes("skills/list");
  fs.appendFileSync(wire, JSON.stringify({ pid: process.pid, method, params }) + "\\n");
  if (method === "thread/start" || method === "thread/resume") return reply(request, { thread: { id: "thr-skills-fixture" } });
  if (method === "turn/start") return reply(request, { turn: { id: "turn-" + params.input[1].name, status: "completed" } });
  if (firstList) return;
  const skills = Object.entries(skillPaths).filter(([, path]) => fs.existsSync(path))
    .map(([name, path]) => ({ name, path, enabled: !fs.existsSync(path + ".disabled") }));
  reply(request, { data: [{ cwd: params.cwds[0], skills }] });
});
`, { replyWithEmptySkills: false });
  const requests = async () => (await readFile(wire, "utf8")).trim().split("\n").map(line => JSON.parse(line));
  const skillReads = requests => requests.filter(event => event.method === "skills/list");
  const adapter = new CodexAdapter();
  const runtime = new ChaseRuntime({ adapters: [adapter] });
  try {
    const { id } = await runtime.openSession(adapter.targetId, { entryPath, cwd, action: "new", environment: { homeDir } });
    t.mock.timers.enable({ apis: ["Date"] });
    assert.equal((await runtime.command(id, "skill:ready", "after timeout")).complete, true);

    await rm(ready);
    t.mock.timers.tick(5_001);
    const readsBefore = skillReads(await requests()).length;
    const statuses = await Promise.all([runtime.status(id), runtime.status(id), runtime.status(id)]);
    for (const status of statuses) assert.deepEqual(status.availableCommands, []);
    const afterRefresh = await requests();
    const refreshes = skillReads(afterRefresh).slice(readsBefore);
    assert.equal(refreshes.length, 1);
    assert.deepEqual(refreshes[0].params, { cwds: [cwd], forceReload: true });
    assert.equal(afterRefresh.some(event => event.pid === refreshes[0].pid && event.method.startsWith("thread/")), false);

    await Promise.all([writeFile(added, "Added skill"), writeFile(prompt, "Read this prompt live")]);
    const { availableCommands } = await runtime.status(id);
    assert.deepEqual(availableCommands.map(command => command.name), ["prompts:fresh"]);
    assert.equal(skillReads(await requests()).length, readsBefore + 1);

    t.mock.timers.tick(5_001);
    assert.equal((await runtime.command(id, "skill:added", "newly enabled")).complete, true);
    await writeFile(added + ".disabled", "");
    await assert.rejects(runtime.command(id, "skill:added"), { code: "NOT_SUPPORTED" });
    const turns = (await requests()).filter(event => event.method === "turn/start");
    assert.deepEqual(turns.map(({ params }) => params.input), [
      [{ type: "text", text: "$ready after timeout" }, { type: "skill", name: "ready", path: ready }],
      [{ type: "text", text: "$added newly enabled" }, { type: "skill", name: "added", path: added }],
    ]);
  } finally {
    await runtime.shutdown();
  }
});
