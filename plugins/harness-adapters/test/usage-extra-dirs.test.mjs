import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, unlink, writeFile } from "node:fs/promises";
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

const cases = {
  "claude-code": { env: "HIKOO_NATIVE_CLAUDE_DIR", paths: [buddyPath], data: jsonl({ type: "assistant", sessionId, timestamp: ts,
    message: { id: messageId, model: "fixture", usage: { input_tokens: 11, output_tokens: 3 } } }) },
  codex: { env: "HIKOO_NATIVE_CODEX_DIR", paths: ["sessions/seat/rollout-test.jsonl", "archived_sessions/rollout-test.jsonl"],
    data: jsonl({ type: "session_meta", payload: { id: sessionId } }, { timestamp: ts, payload: { type: "token_count", model: "fixture",
      info: { last_token_usage: { input_tokens: 11, output_tokens: 3 } } } }) },
  codebuddy: buddyFixture("CODEBUDDY_CONFIG_DIR"),
  "codebuddy-cn": buddyFixture("CODEBUDDY_CONFIG_DIR"),
  dsh: { env: "DSH_HOME", paths: ["sessions/seat/session.v4.jsonl.zstd"], data: zstdCompressSync(Buffer.from(jsonl(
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
  zcode: { env: "HIKOO_NATIVE_ZCODE_DIR", paths: [zcodePath, `.zcode/${zcodePath}`], data: zcode },
};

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
    const module = await import(`../${name}/dist/index.js`);
    const instance = name === "codex" ? undefined : await module.default.activate({ host: { emitEvent() {} } });
    if (instance?.dispose) t.after(() => instance.dispose());
    const read = instance?.methods["adapter.usage.read"] ?? (options => new module.CodexAdapter().readUsage(options));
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
  });
}
