import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, truncate, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { zstdCompressSync } from "node:zlib";

const ts = "2026-01-02T03:04:05.000Z", time = Date.parse(ts);
const sessionId = "same-session", messageId = "same-message";
const jsonl = (...rows) => rows.map(row => JSON.stringify(row)).join("\n") + "\n";
const buddy = jsonl({ type: "message", role: "assistant", sessionId, id: messageId, timestamp: ts,
  message: { model: "fixture", usage: { input_tokens: 11, output_tokens: 3 } } });
const trae = jsonl({ type: "token_usage_record", timestamp: ts, payload: { thread_id: sessionId, response_id: messageId,
  model_identity: "fixture", usage: { input_tokens: 11, output_tokens: 3 } } });
const pi = jsonl({ id: messageId, timestamp: ts, message: { role: "assistant", model: "fixture", usage: { input: 11, output: 3 } } });
const kimi = jsonl({ type: "usage.record", time: ts, model: "fixture", usage: { inputOther: 11, output: 3 } });
const grok = JSON.stringify({ sessionId, turns: [{ turnId: messageId, endedAt: ts, primaryModelId: "fixture", inputTokens: 11, outputTokens: 3 }] });
const mini = jsonl({ message_id: messageId, message: { role: "assistant", model: "fixture", timestamp: ts, usage: { input: 11, output: 3 } } });
const gemini = JSON.stringify({ sessionId, messages: [{ id: messageId, type: "gemini", timestamp: ts, model: "fixture", tokens: { input: 11, output: 3 } }] });
const opencode = JSON.stringify({ id: messageId, sessionID: sessionId, role: "assistant", modelID: "fixture", time: { created: time }, tokens: { input: 11, output: 3 } });
const zcode = jsonl({ type: "model_io", requestId: messageId, completedAt: ts, model: { modelId: "fixture" },
  response: { usage: { inputTokens: 11, outputTokens: 3 } } });
const buddyPath = `projects/seat/${sessionId}.jsonl`;
const buddyFixture = env => ({ env, paths: [buddyPath, `hikoo-profile/${buddyPath}`], data: buddy, buddyLayout: true });
const traePath = "sessions/seat/rollout-test.jsonl", traeArchive = "archived_sessions/seat/rollout-test.jsonl";
const piPath = `sessions/seat/${sessionId}.jsonl`, grokPath = `agent-host/sessions/${sessionId}/usage.json`;
const miniPath = "v2/sessions/seat/messages.jsonl", geminiPath = "tmp/seat/session-test.json", zcodePath = "cli/rollout/seat/model-io-test.jsonl";
const openCodePath = `storage/message/${sessionId}/message.json`;
const antigravityLogs = id => `brain/${id}/.system_generated/logs`;
const antigravityPath = `${antigravityLogs(sessionId)}/transcript.jsonl`;
const antigravityPlanner = { type: "PLANNER_RESPONSE", status: "DONE", step_index: 1, created_at: ts, model: "fixture",
  input_tokens: 11, cache_read_tokens: 0, output_tokens: 3 };
const antigravityCli = { env: "HIKOO_NATIVE_ANTIGRAVITY_CLI_DIR",
  paths: [antigravityPath, `.gemini/antigravity-cli/${antigravityPath}`], data: jsonl(antigravityPlanner), responseId: "step-1" };
const antigravity = { ...antigravityCli, env: "HIKOO_NATIVE_ANTIGRAVITY_DIR",
  paths: [antigravityPath, `.gemini/antigravity/${antigravityPath}`, `antigravity/${antigravityPath}`] };

const cases = {
  "antigravity-cli": antigravityCli,
  antigravity,
  "claude-code": { env: "HIKOO_NATIVE_CLAUDE_DIR", paths: [buddyPath], data: jsonl({ type: "assistant", sessionId, timestamp: ts,
    message: { id: messageId, model: "fixture", usage: { input_tokens: 11, output_tokens: 3 } } }) },
  codex: { env: "HIKOO_NATIVE_CODEX_DIR", paths: ["sessions/seat/rollout-test.jsonl", "archived_sessions/rollout-test.jsonl"],
    data: jsonl({ type: "session_meta", payload: { id: sessionId } }, { timestamp: ts, payload: { type: "token_count", model: "fixture",
      info: { last_token_usage: { input_tokens: 11, output_tokens: 3 } } } }) },
  codebuddy: buddyFixture("CODEBUDDY_CONFIG_DIR"),
  "codebuddy-cn": buddyFixture("CODEBUDDY_CONFIG_DIR"),
  dsh: { env: "DSH_HOME", paths: ["sessions/seat/session.v4.jsonl.zstd"], responseId: messageId, data: zstdCompressSync(Buffer.from(jsonl(
    { type: "session", version: 4, id: sessionId }, { type: "assistant/message", time, data: {
      usage: { inputTokens: 11, outputTokens: 3 }, message: { id: messageId, source: { model: "fixture" } },
    } },
  ))) },
  "gemini-cli": { env: "GEMINI_CLI_HOME", paths: [`.gemini/${geminiPath}`, geminiPath], data: gemini },
  "grok-cli": { env: "GROK_HOME", paths: [grokPath, `hikoo-profile/${grokPath}`], data: grok },
  kimi: { env: "HIKOO_NATIVE_KIMI_DIR", paths: [`sessions/seat/${sessionId}/agents/main/wire.jsonl`], data: kimi },
  "minimax-code": { env: "MINIMAX_DATA_DIR", paths: [miniPath, `hikoo-profile/${miniPath}`], data: mini, manifest: true },
  opencode: { env: "HIKOO_NATIVE_OPENCODE_DIR", paths: [openCodePath, `data/opencode/${openCodePath}`, "data/opencode/opencode.db", "opencode.db"], data: opencode },
  "pi-cli": { env: "PI_CODING_AGENT_DIR", paths: [piPath, `hikoo-profile/${piPath}`], data: pi },
  "qwen-code": { env: "QWEN_HOME", paths: ["usage/token-usage-2026-01.jsonl"], data: jsonl({ id: messageId, executionId: sessionId, timestamp: ts,
    model: "fixture", inputTokens: 11, outputTokens: 3 }) },
  trae: { env: "TRAECLI_HOME", paths: [traePath, `cli/${traePath}`, `cli/${traeArchive}`, traeArchive], data: trae },
  "trae-cn": { env: "TRAECLI_HOME", paths: [traePath, `cli/${traePath}`, `cli/${traeArchive}`, traeArchive], data: trae },
  workbuddy: buddyFixture("WORKBUDDY_CONFIG_DIR"),
  "workbuddy-ai": buddyFixture("WORKBUDDY_AI_CONFIG_DIR"),
  zcode: { env: "HIKOO_NATIVE_ZCODE_DIR", paths: [zcodePath, `.zcode/${zcodePath}`], data: zcode, responseId: messageId },
};

async function usageReader(name, t) {
  const module = await import(`../${name}/dist/index.js`);
  if (name === "codex") return options => new module.CodexAdapter().readUsage(options);
  if (name === "antigravity") {
    const adapter = module.createAntigravityAdapter();
    return options => adapter.readUsage(options);
  }
  const instance = await module.default.activate({ host: { emitEvent() {} } });
  if (instance.dispose) t.after(() => instance.dispose());
  return instance.methods["adapter.usage.read"];
}

async function seed(profile, path, fixture, openDatabases) {
  const file = join(profile, path);
  await mkdir(dirname(file), { recursive: true });
  if (file.endsWith("opencode.db")) {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(file);
    try {
      db.exec("PRAGMA journal_mode=WAL; CREATE TABLE message (id TEXT PRIMARY KEY, time_created INTEGER, data TEXT)");
      db.prepare("INSERT INTO message VALUES (?, ?, ?)").run(messageId, time, fixture.data);
      if (path.startsWith("data/")) openDatabases.push(db);
    } finally { if (!openDatabases.includes(db)) db.close(); }
  } else {
    await writeFile(file, fixture.data);
    if (fixture.manifest) await writeFile(join(dirname(file), "manifest.json"), JSON.stringify({ sessionId }));
  }
  return file;
}

for (const [name, fixture] of Object.entries(cases)) {
  test(`${name} scans extraDir layouts, keeps attribution and isolates repeated IDs`, async t => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "hikoo-extra-usage-")));
    const openDatabases = [];
    t.after(async () => {
      for (const db of openDatabases) db.close();
      await rm(root, { recursive: true, force: true });
    });
    const native = join(root, "native");
    const original = await seed(native, fixture.paths[0], fixture, openDatabases);
    const previous = process.env[fixture.env];
    process.env[fixture.env] = native;
    t.after(() => { if (previous === undefined) delete process.env[fixture.env]; else process.env[fixture.env] = previous; });
    const read = await usageReader(name, t);
    assert.deepEqual((await read({})).presentFiles, [original]);

    const profiles = [
      { dir: join(root, "pool"), sourceKind: "account-pool", accountId: "one", identityId: "agent", workspaceId: "project", memberId: "lead" },
      { dir: join(root, "clean"), sourceKind: "clean-profile" },
      { dir: join(root, "member"), sourceKind: "member-harness", workspaceId: "project", memberId: "lead" },
      { dir: join(root, "other-pool"), sourceKind: "account-pool", accountId: "two" },
    ];
    const files = await Promise.all(profiles.map(({ dir }, i) => seed(dir, fixture.paths[i % fixture.paths.length], fixture, openDatabases)));
    const liveWal = name === "opencode" ? join(root, "member", "data", "opencode", "opencode.db-wal") : undefined;
    const wal = liveWal && await readFile(liveWal);
    const before = await Promise.all(files.map(file => readFile(file)));
    const first = await read({ extraDirs: profiles });
    const byPath = new Map(first.scannedFiles.map(file => [file.path, file.records]));
    assert.deepEqual(new Set(first.presentFiles), new Set([original, ...files]));
    for (let i = 0; i < files.length; i++) {
      const rows = byPath.get(files[i]);
      assert.equal(rows?.length, 1);
      const [{ sourceKind, accountId, workspaceId, memberId, identityId, inputTokens, freshInputTokens, outputTokens }] = rows;
      const expected = profiles[i];
      assert.deepEqual([sourceKind, accountId, workspaceId, memberId, identityId],
        [expected.sourceKind, expected.accountId, expected.workspaceId, expected.memberId, expected.identityId]);
      assert.deepEqual([inputTokens ?? freshInputTokens, outputTokens], [11, 3]);
      if (fixture.responseId) assert.equal(rows[0].responseId, fixture.responseId);
    }
    const ids = files.map(file => byPath.get(file)[0].id);
    assert.equal(new Set(ids).size, ids.length);
    const knownFiles = Object.fromEntries(first.scannedFiles.map(({ path, mtimeMs, size }) => [path, { mtimeMs, size, parserVersion: first.parserVersion }]));
    const warm = await read({ extraDirs: profiles, knownFiles });
    assert.deepEqual(new Set(warm.presentFiles), new Set(first.presentFiles));
    assert.deepEqual(warm.scannedFiles, []);
    assert.deepEqual(await Promise.all(files.map(file => readFile(file))), before);
    if (liveWal) {
      assert.deepEqual(await readFile(liveWal), wal);
      await assert.rejects(readFile(join(root, "other-pool", "opencode.db-wal")), { code: "ENOENT" });
      await assert.rejects(readFile(join(root, "other-pool", "opencode.db-shm")), { code: "ENOENT" });
    }
    if (fixture.buddyLayout) {
      const profile = join(native, "hikoo-profile");
      const nested = await seed(profile, buddyPath, fixture, openDatabases);
      const combined = await read({ extraDirs: [{ dir: profile, sourceKind: "clean-profile" }] });
      assert.deepEqual(combined.scannedFiles.map(file => [file.path, file.records[0]?.sourceKind]), [[original, undefined], [nested, "clean-profile"]]);
      const [baseId, nestedId] = combined.scannedFiles.map(file => file.records[0].id);
      assert.notEqual(baseId, nestedId);
      await unlink(original);
      const wrapperOnly = await read({});
      assert.deepEqual(wrapperOnly.scannedFiles.map(file => [file.path, file.records[0]?.id]), [[nested, nestedId]]);

      await seed(join(profile, "hikoo-profile"), buddyPath, fixture, openDatabases);
      process.env[fixture.env] = profile;
      const explicitProfile = await read({});
      assert.deepEqual(explicitProfile.scannedFiles.map(file => [file.path, file.records[0]?.id]), [[nested, nestedId]]);
    }
    if (name === "zcode") {
      const retry = (attempt, inputTokens, outputTokens) => ({ ...JSON.parse(fixture.data), attempt, response: { usage: { inputTokens, outputTokens } } });
      const early = retry(1, 5, 1), final = retry(2, 50, 9);
      for (const rows of [[early, final, final], [final, early]]) {
        await writeFile(original, jsonl(...rows));
        const { scannedFiles: [{ records }] } = await read({});
        assert.equal(records.find(row => row.responseId === messageId)?.inputTokens, 50);
        assert.equal(records.find(row => row.responseId === `${messageId}#attempt-1`)?.inputTokens, 5);
        assert.equal(records.reduce((sum, row) => sum + row.inputTokens + row.outputTokens, 0), 65);
      }
    }
  });
}

for (const name of ["antigravity-cli", "antigravity"]) {
  test(`${name} reconciles finalized and cancelled transcript steps with the live counters`, async t => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "hikoo-antigravity-usage-")));
    const { env } = cases[name], previous = process.env[env];
    const native = join(root, "native");
    process.env[env] = native;
    t.after(async () => {
      if (previous === undefined) delete process.env[env]; else process.env[env] = previous;
      await rm(root, { recursive: true, force: true });
    });
    const full = join(native, antigravityLogs(sessionId), "transcript_full.jsonl");
    const compact = join(native, antigravityPath);
    const steps = [
      { type: "USER_INPUT", step_index: 0, content: "prompt", cwd: root },
      antigravityPlanner,
      { ...antigravityPlanner, type: "CHECKPOINT", step_index: 2, model: undefined, input_tokens: 5, cache_write_tokens: 7 },
      { ...antigravityPlanner, status: "CANCELED", step_index: 3, cache_read_tokens: 2, output_tokens: 1 },
      { ...antigravityPlanner, status: "PENDING", step_index: 4, input_tokens: 0, output_tokens: 0 },
    ];
    const contents = jsonl(...steps);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, contents);
    await writeFile(compact, jsonl(...steps.slice(0, 3), { ...steps[3], status: "RUNNING", output_tokens: 50 }, ...steps.slice(3)));
    const oversized = join(native, antigravityLogs("oversized"), "transcript_full.jsonl");
    await mkdir(dirname(oversized), { recursive: true });
    await writeFile(oversized, contents);
    await truncate(oversized, 64 * 1024 * 1024 + 1);
    const escaped = join(root, "escaped", antigravityPath);
    await mkdir(dirname(escaped), { recursive: true });
    await writeFile(escaped, contents);
    const linked = join(native, antigravityLogs("linked"), "transcript.jsonl");
    await mkdir(dirname(linked), { recursive: true });
    await symlink(escaped, linked);
    const invalid = join(native, antigravityLogs("invalid..id"), "transcript.jsonl");
    await mkdir(dirname(invalid), { recursive: true });
    await writeFile(invalid, contents);

    const read = await usageReader(name, t);
    const scan = await read({ since: time });
    assert.deepEqual(new Set(scan.presentFiles), new Set([compact, oversized]));
    const records = scan.scannedFiles.find(file => file.path === compact).records;
    assert.deepEqual(records.map(row => [row.responseId, row.model, row.workspacePath]), [1, 2, 3].map(step => [`step-${step}`, "fixture", root]));
    assert.equal(scan.scannedFiles.find(file => file.path === oversized).records.length, 0);
    const evidence = await import(`../${name}/dist/turn-evidence.js`);
    const live = name === "antigravity-cli"
      ? await evidence.readAntigravityCliTurnEvidence(sessionId, native, "prompt", undefined, { allowIncomplete: true, maxAttempts: 1 })
      : await evidence.readAntigravityTurnEvidence(sessionId, native, "USER_INPUT", "prompt", undefined, { allowIncomplete: true });
    assert.deepEqual(live, { ...(name === "antigravity" && { nativeFailed: true }),
      turnUsage: { source: live.turnUsage.source, responseIds: records.map(row => row.responseId),
      inputTokens: 36, outputTokens: 7, cachedInputTokens: 2, cacheWriteInputTokens: 7 } });
    assert.deepEqual(records.reduce((sums, row) =>
      sums.map((sum, i) => sum + [row.inputTokens, row.outputTokens, row.cacheReadTokens, row.cacheWriteTokens ?? 0][i]), [0, 0, 0, 0]),
    [live.turnUsage.inputTokens, live.turnUsage.outputTokens, live.turnUsage.cachedInputTokens, live.turnUsage.cacheWriteInputTokens]);
    assert.equal((await read({ since: time + 1 })).scannedFiles.flatMap(file => file.records).length, 0);
    await unlink(compact);
    const fallback = await read({});
    assert.deepEqual(fallback.scannedFiles.find(file => file.path === full).records, records);
  });
}
