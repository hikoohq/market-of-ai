import { strict as assert } from "node:assert";
import { promises as filesystem } from "node:fs";
import { lstat, mkdir, readdir, readFile, readlink, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { CodexAdapter } from "./index.js";
import { mountAssessmentSkills, mountCodexSkills, syncCodexSkills } from "./launch.js";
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

test("workbench only discovers the thread logged by this Codex launch and verified by its rollout", async t => {
  const { options, link, original } = await ordinaryProfile(t), adapter = new CodexAdapter();
  const launch = await adapter.prepareTuiLaunch({ options, discoverNativeSession: true });
  t.after(() => launch.cleanup?.());
  assert.ok(launch.discoverNativeSession);
  const log = JSON.parse(launch.args.find(arg => arg.startsWith("log_dir="))!.slice(8));
  const dir = join(options.environment.env.CODEX_HOME, "sessions");
  await mkdir(dir);
  const id = "0191177c-0901-7c66-a166-1d0573e9c317", other = id.slice(0, -1) + "8";
  const rollout = (id: string, cwd: string) => writeFile(join(dir, "rollout-test-" + id + ".jsonl"),
    JSON.stringify({ type: "session_meta", payload: { id, cwd } }) + "\n");
  await rollout(other, options.cwd);
  assert.equal(await launch.discoverNativeSession(), undefined);
  await writeFile(join(log, "codex-tui.log"), `INFO session_loop{thread_id=${id}}: codex_core::codex: started\n`);
  await rollout(id, dir);
  assert.equal(await launch.discoverNativeSession(), undefined);
  await rollout(id, options.cwd);
  assert.equal(await launch.discoverNativeSession(), id);
  const span = (key: string) => `INFO session_loop{thread_id=${key}}: started\n`;
  await writeFile(join(log, "codex-tui.log"), span(other) + span(id) + span(id));
  assert.equal(await launch.discoverNativeSession(), undefined);
  const alias = join(options.cwd, "work-link");
  await symlink(options.cwd, alias, "junction");
  await rollout(other, dir);
  await rollout(id, alias);
  assert.equal(await launch.discoverNativeSession(), id);
  await launch.cleanup!();
  assert.equal(await readlink(link), original);
  await assert.rejects(lstat(log), { code: "ENOENT" });
});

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

test("W2-31 Codex closes Windows copy mounts for explicit, implicit and assessment profiles", { skip: process.platform === "win32" }, async t => {
  const root = join(await realpath(await temporary(t)), "Users Test User 技能配置");
  const dirPath = join(root, "frozen skill"), entryFile = join(dirPath, "SKILL.md");
  await mkdir(dirPath, { recursive: true });
  await writeFile(entryFile, "---\nname: fixture\ndescription: Test skill\n---\n# Frozen\n");
  const contents = await readFile(entryFile, "utf8");
  const configDir = join(root, "profile"), explicit = { configDir }, implicit = { env: { CODEX_HOME: configDir } };
  const options = { cwd: root, action: "new" as const, skills: [{ name: "fixture", dirPath, entryFile }] };
  const entryPath = await appServer(root, `read(msg => {
    if (msg.method === "config/read") return reply(msg, { config: { default_permissions: "hikoo-assessment" } });
    if (msg.method === "thread/start") return reply(msg, { thread: { id: "thread", turns: [] } });
  });`);
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { value: "win32" });
  const attempts: string[] = [];
  t.mock.method(filesystem, "symlink", async (_source: string, _target: string, type: string) => {
    attempts.push(type);
    throw Object.assign(new Error("Fixture refuses directory links"), { code: "EPERM" });
  });
  syncBuiltinESMExports();
  t.after(() => { Object.defineProperty(process, "platform", platform); t.mock.restoreAll(); syncBuiltinESMExports(); });
  const adapter = new CodexAdapter();
  try {
    for (const [environment, assessmentWorkspace] of [[explicit, false], [implicit, false], [explicit, true]] as const) {
      const mounted = join(assessmentWorkspace ? join(root, ".agents") : configDir, "skills", "fixture");
      const input = { ...options, entryPath, environment, assessmentWorkspace: assessmentWorkspace || undefined };
      const session = await adapter.openSession(input);
      try {
        assert.equal(await readFile(join(mounted, "SKILL.md"), "utf8"), contents);
        if (assessmentWorkspace) await assert.rejects(lstat(join(root, ".agents", ".hikoo-skill-mounts")), { code: "ENOENT" });
      }
      finally { await session.close(); }
      await assert.rejects(lstat(mounted), { code: "ENOENT" });
      const releasedDir = assessmentWorkspace ? join(root, ".agents") : join(configDir, ".hikoo-skill-mounts");
      await assert.rejects(lstat(releasedDir), { code: "ENOENT" });
      await assert.rejects(adapter.openSession({ ...input, entryPath: join(root, "missing-cli") }));
      await assert.rejects(lstat(mounted), { code: "ENOENT" });
    }
    const tui = await adapter.prepareTuiLaunch({ options: { ...options, entryPath, environment: explicit } });
    const mounted = join(configDir, "skills", "fixture");
    try { assert.equal(await readFile(join(mounted, "SKILL.md"), "utf8"), contents); }
    finally { await tui.cleanup?.(); }
    await assert.rejects(lstat(mounted), { code: "ENOENT" });
    assert.equal(await readFile(entryFile, "utf8"), contents);
    const original = await mountCodexSkills(configDir, options.skills, { sessionOwned: false });
    const replacementDir = join(root, "next freeze"), replacementFile = join(replacementDir, "SKILL.md");
    await mkdir(replacementDir);
    await writeFile(replacementFile, contents + "Updated\n");
    const replacement = [{ name: "fixture", dirPath: replacementDir, entryFile: replacementFile }];
    assert.deepEqual(await syncCodexSkills(configDir, replacement, false), []);
    const refreshed = await mountCodexSkills(configDir, replacement, { sessionOwned: false });
    assert.deepEqual(refreshed.paths, [mounted]);
    await original.cleanup();
    assert.equal(await readFile(join(mounted, "SKILL.md"), "utf8"), contents + "Updated\n");
    await refreshed.cleanup();
    await assert.rejects(lstat(mounted), { code: "ENOENT" });
    await mkdir(mounted);
    await writeFile(join(mounted, "SKILL.md"), "user-owned");
    assert.deepEqual(await syncCodexSkills(configDir, replacement), []);
    assert.equal(await readFile(join(mounted, "SKILL.md"), "utf8"), "user-owned");
  } finally { t.diagnostic("Codex mount attempts " + JSON.stringify(attempts)); }
});

for (const mode of ["junction", "copy"] as const) {
  test("W2-31 B4 Codex retains a shared " + mode + " until both sessions close", { skip: process.platform === "win32" }, async t => {
    const root = join(await realpath(await temporary(t)), "Users Test User 技能配置");
    const dirPath = join(root, "frozen skill"), entryFile = join(dirPath, "SKILL.md"), configDir = join(root, "shared profile");
    const contents = "---\nname: fixture\ndescription: Test skill\n---\n# Frozen\n";
    await mkdir(dirPath, { recursive: true });
    await writeFile(entryFile, contents);
    const entryPath = await appServer(root, 'read(msg => { if (msg.method === "thread/start") return reply(msg, { thread: { id: "thread", turns: [] } }); });');
    const previousPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
    const makeLink = filesystem.symlink;
    const attempts: string[] = [];
    Object.defineProperty(process, "platform", { value: "win32" });
    t.mock.method(filesystem, "symlink", async (source: string, target: string, kind: string) => {
      attempts.push(kind);
      if (mode === "copy") throw Object.assign(new Error("Fixture refuses a junction"), { code: "EPERM" });
      return makeLink(source, target, "dir");
    });
    syncBuiltinESMExports();
    t.after(() => { Object.defineProperty(process, "platform", previousPlatform); t.mock.restoreAll(); syncBuiltinESMExports(); });
    const adapter = new CodexAdapter();
    const options = { cwd: root, action: "new" as const, entryPath, environment: { configDir },
      skills: [{ name: "fixture", dirPath, entryFile }] };
    const mount = join(configDir, "skills", "fixture");
    const secondSource = join(root, "second freeze"), secondEntry = join(secondSource, "SKILL.md");
    await mkdir(secondSource);
    await writeFile(secondEntry, contents);
    for (const [firstToClose, distinctSources] of [[1, false], [0, false], [0, true]] as const) {
      const a = await adapter.openSession(options);
      let b: Awaited<ReturnType<typeof adapter.openSession>> | undefined;
      try {
        const inode = (await lstat(mount)).ino;
        b = await adapter.openSession(distinctSources
          ? { ...options, skills: [{ name: "fixture", dirPath: secondSource, entryFile: secondEntry }] } : options);
        await [a, b][firstToClose]!.close();
        if (distinctSources) await rm(dirPath, { recursive: true });
        const surviving = await readFile(join(mount, "SKILL.md"), "utf8").catch((error: NodeJS.ErrnoException) => error.code);
        t.diagnostic(mode + " after closing session " + firstToClose + (distinctSources ? " and releasing its freeze: " : ": ")
          + (surviving === contents ? "mounted" : surviving));
        assert.equal(surviving, contents);
        if (!distinctSources || mode === "copy") assert.equal((await lstat(mount)).ino, inode);
        else assert.equal(await readlink(mount), secondSource);
      } finally {
        await b?.close();
        await a.close();
      }
      await assert.rejects(lstat(mount), { code: "ENOENT" });
    }
    assert.deepEqual(attempts, Array(mode === "junction" ? 4 : 3).fill("junction"));
  });
}

test("W2-31 Codex TUI restores a matching original link without a backup file", { skip: process.platform === "win32" }, async t => {
  const root = await realpath(await temporary(t)), configDir = join(root, "profile"), skillsDir = join(configDir, "skills");
  const original = join(skillsDir, "fixture"), prior = join(root, "previous"), dirPath = join(root, "frozen");
  const contents = "---\nname: fixture\ndescription: Test skill\n---\n# Frozen\n";
  await Promise.all([mkdir(skillsDir, { recursive: true }), mkdir(prior), mkdir(dirPath)]);
  const entryFile = join(dirPath, "SKILL.md");
  await Promise.all([writeFile(join(prior, "SKILL.md"), contents), writeFile(entryFile, contents)]);
  await symlink(prior, original, "dir");
  const adapter = new CodexAdapter(), entryPath = await appServer(root, "");
  const launch = await adapter.prepareTuiLaunch({ options: { cwd: root, entryPath, action: "new",
    environment: { configDir }, skills: [{ name: "fixture", dirPath, entryFile }] } });
  try {
    assert.equal(await readlink(original), dirPath);
    assert.deepEqual(await readdir(skillsDir), ["fixture"]);
  } finally {
    await launch.cleanup?.();
  }
  assert.equal(await readlink(original), prior);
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
