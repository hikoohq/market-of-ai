import { strict as assert } from "node:assert";
import { lstat, mkdir, readFile, readlink, realpath, rename, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { CodexAdapter } from "./index.js";
import { mountAssessmentSkills } from "./launch.js";
import { appServer, temporary } from "./test/fixture.js";

async function ordinaryProfile(t: TestContext) {
  const home = await realpath(await temporary(t));
  const codexHome = join(home, ".codex"), skills = join(codexHome, "skills");
  const link = join(skills, "fixture"), native = join(codexHome, "native"), frozen = join(home, "frozen");
  const original = "../native";
  for (const dir of [native, frozen, skills]) await mkdir(dir, { recursive: true });
  for (const dir of [native, frozen]) await writeFile(join(dir, "SKILL.md"), "# Fixture\nSame material.\n");
  await symlink(original, link);
  const entryPath = await appServer(home, `
read(msg => {
  if (msg.method !== "thread/start") return;
  if (msg.params.model === "fail") return send({ id: msg.id, error: { code: -32600, message: "fixture start failed" } });
  reply(msg, { thread: { id: "thread" } });
});
`);
  const skill = { name: "fixture", dirPath: frozen, entryFile: join(frozen, "SKILL.md") };
  const options = { entryPath, cwd: home, action: "new" as const, skills: [skill],
    environment: { env: { HOME: home, CODEX_HOME: codexHome } } };
  return { options, link, native, original, skill };
}

test("M-30 ordinary session restores the exact relative skill link on close and startup failure", async t => {
  const { options, link, original, skill } = await ordinaryProfile(t);
  const adapter = new CodexAdapter();
  const session = await adapter.openSession(options);
  try {
    assert.equal(await readlink(link), skill.dirPath);
  } finally {
    await session.close();
  }
  const current = await readlink(link).catch(error => error.code);
  t.diagnostic(JSON.stringify({ path: ".codex/skills/fixture", original, afterClose: current }));
  assert.equal(current, original);
  await assert.rejects(adapter.openSession({ ...options, model: "fail" }), /fixture start failed/);
  assert.equal(await readlink(link), original);
  await adapter.prepareLaunch(options);
  assert.equal(await readlink(link), original);
});

test("M-30 concurrent ordinary sessions retain the mount until the last close", async t => {
  const { options, link, original, skill } = await ordinaryProfile(t);
  const adapter = new CodexAdapter();
  const [one, two] = await Promise.all([adapter.openSession(options), adapter.openSession(options)]);
  try {
    await one.close();
    assert.equal(await readlink(link), skill.dirPath);
  } finally {
    await Promise.all([one.close(), two.close()]);
  }
  assert.equal(await readlink(link), original);
});

test("M-30 TUI and ordinary sessions share the same skill reference count", async t => {
  const { options, link, original, skill } = await ordinaryProfile(t);
  const adapter = new CodexAdapter();
  const tui = await adapter.prepareTuiLaunch({ options });
  try {
    const session = await adapter.openSession(options);
    await session.close();
    assert.equal(await readlink(link), skill.dirPath);
  } finally {
    await tui.cleanup?.();
  }
  assert.equal(await readlink(link), original);
});

test("M-30 preserves conflicts and rolls back earlier links in the same batch", async t => {
  const { options, link, native, original, skill } = await ordinaryProfile(t);
  await writeFile(join(native, "SKILL.md"), "# Fixture\nDifferent material.\n");
  await mkdir(join(options.environment.env.CODEX_HOME, "skills", "directory"));
  const adapter = new CodexAdapter(), earlier = link + "-earlier";
  for (const name of ["fixture", "directory", "../escape"]) {
    const session = adapter.openSession({ ...options, skills: [{ ...skill, name: "fixture-earlier" }, { ...skill, name }] })
      .then(async opened => { await opened.close(); });
    await assert.rejects(session, name === "../escape"
      ? { code: "INVALID_ARGUMENT" }
      : { code: "CONFLICT", details: { code: "SKILL_MOUNT_CONFLICT", skill: name } });
    assert.equal(await readlink(link), original);
    assert.equal((await lstat(join(options.environment.env.CODEX_HOME, "skills", "directory"))).isDirectory(), true);
    await assert.rejects(lstat(earlier), { code: "ENOENT" });
  }
});

test("M-30 restores dangling relative skill links after the final session", async t => {
  const { options, link, native, original } = await ordinaryProfile(t);
  await rename(native, native + "-offline");
  const session = await new CodexAdapter().openSession(options);
  await session.close();
  assert.equal(await readlink(link), original);
});

test("M-30 R-4b preserves read errors from the requested skill", async t => {
  const { options, original, link, skill } = await ordinaryProfile(t);
  const dirPath = join(options.cwd, "missing-entry");
  await mkdir(dirPath);
  await assert.rejects(new CodexAdapter().openSession({
    ...options, skills: [{ ...skill, dirPath, entryFile: join(dirPath, "SKILL.md") }],
  }), { code: "INVALID_ARGUMENT", details: { code: "SKILL_MISSING_ENTRYPOINT" } });
  assert.equal(await readlink(link), original);
});

test("Codex makes the sealed assessment skill readable without installing it to the login profile", async t => {
  const workspace = await realpath(await temporary(t));
  const directory = join(workspace, "sealed"), configDir = join(workspace, "profile");
  const skill = { name: "fixture", dirPath: directory, entryFile: join(directory, "SKILL.md") };
  await mkdir(directory);
  await writeFile(skill.entryFile, "sealed original\n");
  const options = { action: "new" as const, entryPath: join(workspace, "codex"), cwd: workspace,
    environment: { configDir }, assessmentWorkspace: true as const, skills: [skill] };
  const launch = await new CodexAdapter().prepareLaunch(options);
  assert.ok(launch.args.some(arg => arg.includes(JSON.stringify(directory) + '="read"')));
  await assert.rejects(lstat(join(configDir, "skills")), { code: "ENOENT" });
  const [link] = await mountAssessmentSkills(workspace, [skill]);
  assert.equal(await readlink(link), directory);
  assert.deepEqual(await mountAssessmentSkills(workspace, [{ ...skill, dirPath: configDir }]), []);
  assert.equal(await readlink(link), directory);
});

test("Codex sets thread permissions at start and resume while respecting the outer write boundary", async t => {
  const cwd = await temporary(t), launcher = join(cwd, "launcher"), observed = join(cwd, "permission.json");
  await writeFile(launcher, '#!/bin/sh\nexec "$@"\n', { mode: 0o755 });
  const entryPath = await appServer(cwd, `
read((msg) => {
  const args = process.argv.slice(2);
  if (msg.method === "config/read") return reply(msg, { config: args.includes('default_permissions="hikoo-assessment"')
    ? { default_permissions: "hikoo-assessment", features: { shell_tool: false, unified_exec: false } }
    : { sandbox_mode: "danger-full-access", approval_policy: "never" } });
  if (msg.method === "thread/read") return reply(msg, { thread: { id: msg.params.threadId, turns: [] } });
  if (msg.method === "thread/resume" && msg.params.threadId === "busy")
    return send({ id: msg.id, error: { code: -32600, message: "thread already has an active writer" } });
  if (msg.method === "thread/start" || msg.method === "thread/resume") {
    fs.writeFileSync(${JSON.stringify(observed)}, JSON.stringify({ params: msg.params, args }));
    return reply(msg, { thread: { id: "thread", turns: [] } });
  }
  if (msg.method === "turn/start") {
    reply(msg, { turn: { id: "turn", status: "inProgress" } });
    notify("turn/completed", { threadId: "thread", turnId: "turn", turn: { id: "turn", status: "completed" } });
  }
});
`);
  const adapter = new CodexAdapter(), base = { entryPath, cwd };
  const outer = { HIKOO_SANDBOX_EXEC: launcher, HIKOO_SANDBOX_WRITE_BOUNDARY: "1" };
  for (const [permissionMode, action, env, restriction, sandbox, approval] of [
    ["read-only", "new", undefined, {}, "read-only", "never"],
    ["edits", "new", undefined, {}, "workspace-write", "on-request"],
    ["edits", "resume", undefined, {}, "workspace-write", "on-request"],
    ["full-access", "new", undefined, {}, "danger-full-access", "never"],
    ["edits", "resume", outer, {}, "danger-full-access", "on-request"],
    ["read-only", "resume", outer, {}, "danger-full-access", "never"],
    ["full-access", "new", outer, { assessmentWorkspace: true }, undefined, "never"],
    ["full-access", "new", outer, { omitTools: true }, undefined, "never"],
  ] as const) {
    const contextWindowTokens = permissionMode === "read-only" ? 1_000_000 : undefined;
    const model = contextWindowTokens ? "fixture-model" : undefined;
    const reasoningEffort = contextWindowTokens ? "high" : undefined;
    const session = await adapter.openSession({ ...base, action, permissionMode, nativeSessionId: "thread",
      environment: { configDir: cwd, env }, model, reasoningEffort, contextWindowTokens, ...restriction });
    try {
      if (action === "resume") await session.send("observe permissions");
      const { params, args } = JSON.parse(await readFile(observed, "utf8"));
      assert.deepEqual([params.sandbox, params.approvalPolicy], [sandbox, approval]);
      assert.equal(args.includes('sandbox_mode="danger-full-access"'), Boolean(env) && !Object.keys(restriction).length);
      assert.deepEqual([params.config?.model_context_window, params.config?.model_auto_compact_token_limit],
        contextWindowTokens ? [1_000_000, 900_000] : [undefined, undefined]);
      assert.equal(args.includes("model_context_window=1000000"), Boolean(contextWindowTokens));
      assert.equal(params.model, model);
      assert.equal(args.find((arg: string) => arg.startsWith("model_reasoning_effort=")),
        reasoningEffort ? 'model_reasoning_effort="high"' : undefined);
    } finally { await session.close(); }
  }
  for (const permissionMode of ["read-only", "edits", "full-access"] as const) {
    const session = await adapter.openSession({ ...base, action: "resume", nativeSessionId: "busy", permissionMode, environment: { configDir: cwd } });
    try { await assert.rejects(session.send("must stay local"), /cannot use the Codex Desktop queue/); }
    finally { await session.close(); }
  }
});
