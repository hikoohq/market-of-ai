import * as assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { readUsage } from "./usage.js";

const timestamp = Date.parse("2026-02-01T00:00:00Z"), since = timestamp - 10;
const tokens = { input: 10, output: 1 };

async function profiles(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "opencode-usage-schema-")));
  const original = process.env.HIKOO_NATIVE_OPENCODE_DIR;
  process.env.HIKOO_NATIVE_OPENCODE_DIR = join(root, "native");
  t.after(async () => {
    if (original === undefined) delete process.env.HIKOO_NATIVE_OPENCODE_DIR;
    else process.env.HIKOO_NATIVE_OPENCODE_DIR = original;
    await rm(root, { recursive: true, force: true });
  });
  return root;
}

async function withDatabase(dir: string, seed: (db: DatabaseSync) => void) {
  await mkdir(dir, { recursive: true });
  const file = join(dir, "opencode.db"), db = new DatabaseSync(file);
  try { seed(db); } finally { db.close(); }
  return file;
}

test("U10 imports both SQLite schemas, deduplicates migrated messages and supports optional columns", async t => {
  const root = await profiles(t);
  const both = await withDatabase(join(root, "both"), db => {
    db.exec("PRAGMA journal_mode=WAL; CREATE TABLE message (id TEXT, time_created INTEGER, data TEXT); CREATE TABLE session_message (session_id TEXT, time_created INTEGER, data TEXT)");
    const legacy = db.prepare("INSERT INTO message VALUES (?, ?, ?)");
    legacy.run("duplicate", timestamp, JSON.stringify({ role: "assistant", modelID: "v1", tokens }));
    legacy.run("v1-only", timestamp, JSON.stringify({ role: "assistant", modelID: "v1", tokens }));
    const insert = db.prepare("INSERT INTO session_message VALUES (?, ?, ?)");
    insert.run("session", timestamp, JSON.stringify({ type: "assistant", id: "duplicate", model: { id: "v2" }, tokens }));
    insert.run("session", timestamp, JSON.stringify({ type: "assistant", id: "other", model: { modelID: "other-v2" }, tokens }));
    insert.run("session", since - 1, JSON.stringify({ type: "assistant", id: "old", tokens }));
  });
  const minimal = await withDatabase(join(root, "minimal"), db => {
    db.exec("CREATE TABLE session_message (session_id TEXT, data TEXT)");
    const insert = db.prepare("INSERT INTO session_message VALUES (?, ?)");
    for (const model of ["row-one", "row-two"]) {
      insert.run("minimal-session", JSON.stringify({ type: "assistant", time: { created: timestamp }, model: { id: model }, tokens }));
    }
    insert.run("minimal-session", JSON.stringify({ type: "assistant", time: { created: since - 1 }, tokens }));
  });
  const extraDirs = [{ dir: dirname(both), sourceKind: "account-pool" as const, accountId: "one" },
    { dir: dirname(minimal), sourceKind: "clean-profile" as const }];
  const first = await readUsage({ since, extraDirs });
  assert.equal(first.parserVersion, 5);
  const messages = first.scannedFiles.find(file => file.path === both)?.records ?? [];
  assert.deepEqual(messages.map(row => [row.responseId, row.nativeSessionId, row.model, row.freshInputTokens, row.outputTokens, row.accountId]),
    [["duplicate", "session", "v2", 10, 1, "one"], ["v1-only", undefined, "v1", 10, 1, "one"], ["other", "session", "other-v2", 10, 1, "one"]]);
  const anonymous = first.scannedFiles.find(file => file.path === minimal)?.records ?? [];
  assert.deepEqual(anonymous.map(row => [row.nativeSessionId, row.model, row.freshInputTokens, row.outputTokens]),
    [["minimal-session", "row-one", 10, 1], ["minimal-session", "row-two", 10, 1]]);
  assert.notEqual(anonymous[0].id, anonymous[1].id);
  const known = Object.fromEntries(first.scannedFiles.map(file => [file.path, { mtimeMs: file.mtimeMs, size: file.size, parserVersion: 4 }]));
  assert.deepEqual((await readUsage({ since, extraDirs, knownFiles: known })).scannedFiles, first.scannedFiles);
  await assert.rejects(readFile(`${both}-wal`), { code: "ENOENT" });
  await assert.rejects(readFile(`${both}-shm`), { code: "ENOENT" });
});

test("U10 reports unsupported tables alongside JSON usage and retries those databases", async t => {
  const root = await profiles(t), unknownRoot = join(root, "unknown"), noData = join(root, "no-data");
  const unknown = await withDatabase(unknownRoot, db => db.exec("CREATE TABLE unfamiliar (data TEXT)"));
  const missing = await withDatabase(noData, db => db.exec("CREATE TABLE session_message (id TEXT)"));
  const file = join(unknownRoot, "storage", "message", "sess", "existing.json");
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify({ id: "existing", role: "assistant", time: { created: timestamp }, tokens }));
  const extraDirs = [unknownRoot, noData].map(dir => ({ dir, sourceKind: "clean-profile" as const }));
  const first = await readUsage({ since, extraDirs });
  assert.deepEqual(first.scannedFiles.map(row => row.path), [file]);
  assert.match(first.notices?.[0] ?? "", /opencode\.db.*尚未计入/);
  const known = Object.fromEntries(first.scannedFiles.map(row => [row.path, { mtimeMs: row.mtimeMs, size: row.size, parserVersion: first.parserVersion }]));
  for (const dbPath of [unknown, missing]) assert.equal(known[dbPath], undefined);
  await withDatabase(unknownRoot, db => {
    db.exec("CREATE TABLE message (id TEXT, data TEXT)");
    db.prepare("INSERT INTO message VALUES (?, ?)").run("recovered", JSON.stringify({ role: "assistant", time: { created: timestamp }, tokens }));
  });
  const second = await readUsage({ since, extraDirs, knownFiles: known });
  assert.deepEqual(second.scannedFiles.map(row => [row.path, row.records[0]?.responseId]), [[unknown, "recovered"]]);
  assert.match(second.notices?.[0] ?? "", /opencode\.db.*尚未计入/);
});
