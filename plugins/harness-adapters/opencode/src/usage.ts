import { constants } from "node:fs";
import { copyFile, lstat, mkdtemp, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import type { HarnessReadUsageOptions, HarnessUsageReadResult, HarnessUsageRecord } from "@hikoo-core/ai-law-contracts";
import { walkFiles } from "@hikoo-core/ai-tide-core";
import { collectExtraUsageTargets, scanLocalUsage, usageId, withLocalUsageAttribution } from "@hikoo-core/ai-tide-core/adapter";
import { OPENCODE_TARGET_ID } from "./location.js";
import { asRecord, asString } from "./transcript.js";

const parserVersion = 5, maxBatchRecords = 4_000, maxBatchFiles = 1_000;
const messageTables = ["message", "session_message"] as const;
const count = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined;

function usageRecord(raw: unknown, root: string, since: number,
  stored: { id?: string; fallbackId?: string; sessionId?: string; time?: unknown }): HarnessUsageRecord | undefined {
  const row = asRecord(raw), tokens = asRecord(row?.tokens);
  if (!row || (row.role !== "assistant" && row.type !== "assistant") || !tokens) return;
  const time = asRecord(row.time), stamp = time?.completed ?? time?.created ?? row.timestamp ?? stored.time;
  const date = new Date(typeof stamp === "number" || typeof stamp === "string" ? stamp : NaN);
  const freshInputTokens = count(tokens.input), outputTokens = count(tokens.output), reasoningTokens = count(tokens.reasoning);
  if (!(date.getTime() >= since) || freshInputTokens === undefined || (outputTokens === undefined && reasoningTokens === undefined)) return;
  const cache = asRecord(tokens.cache), modelInfo = asRecord(row.model);
  const model = asString(row.modelID) ?? asString(modelInfo?.id) ?? asString(modelInfo?.modelID) ?? undefined;
  const provider = asString(row.providerID) ?? asString(modelInfo?.providerID);
  const responseId = asString(row.id) ?? stored.id;
  const id = usageId(root, responseId || stored.fallbackId);
  if (!id) return;
  return { id, responseId, nativeSessionId: asString(row.sessionID) ?? asString(row.sessionId) ?? stored.sessionId,
    ts: date.toISOString(), model, upstreamModel: provider && model ? provider + "/" + model : undefined,
    workspacePath: asString(asRecord(row.path)?.cwd) ?? asString(row.cwd) ?? undefined, freshInputTokens, outputTokens, reasoningTokens,
    cacheReadTokens: count(cache?.read), cacheWriteTokens: count(cache?.write) };
}

function sqliteFileStats(path: string) {
  return Promise.all([path, `${path}-wal`, `${path}-shm`].map(file => lstat(file).catch(() => undefined)));
}

async function readSqliteUsage(dbPath: string, root: string, since: number, versions: Awaited<ReturnType<typeof sqliteFileStats>>): Promise<HarnessUsageRecord[] | null | undefined> {
  let temporary: string | undefined;
  try {
    const sqlite = await import("node:sqlite");
    // A read-only connection can still create WAL sidecars. Open a snapshot under the process's temporary directory.
    temporary = await mkdtemp(join(tmpdir(), "hikoo-opencode-usage-"));
    const snapshot = join(temporary, "opencode.db");
    const copy = (suffix: string) => copyFile(dbPath + suffix, snapshot + suffix, constants.COPYFILE_FICLONE);
    await copy("");
    if (versions[1]) await copy("-wal");
    const current = await sqliteFileStats(dbPath);
    if (versions.slice(0, 2).some((before, index) => {
      const after = current[index];
      return before?.dev !== after?.dev || before?.ino !== after?.ino || before?.size !== after?.size || before?.mtimeMs !== after?.mtimeMs;
    }) || (current[2] && !current[2].isFile())) return;
    const db = new sqlite.DatabaseSync(snapshot, { readOnly: true });
    try {
      const tables = new Map(db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name IN (?, ?)")
        .all(...messageTables).map(row => [row.name, row.sql]));
      if (!tables.size) return versions.some(file => file?.size) ? null : [];
      const records = new Map<string, HarnessUsageRecord>();
      for (const table of messageTables) {
        if (!tables.has(table)) continue;
        const columns = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(column => column.name));
        if (!columns.has("data")) return null;
        const project = (column: string) => columns.has(column) ? column : `NULL AS ${column}`;
        const rowKey = /\bWITHOUT\s+ROWID\b/i.test(String(tables.get(table))) ? "NULL" : "rowid";
        const rows = db.prepare(`SELECT data, ${project("id")}, ${project("session_id")}, ${project("time_created")}, ${rowKey} AS usage_rowid FROM ${table}`).iterate();
        for (const row of rows) {
          if (typeof row.data !== "string") continue;
          let parsed: unknown;
          try { parsed = JSON.parse(row.data); } catch { continue; }
          const id = typeof row.id === "number" ? String(row.id) : asString(row.id) ?? undefined;
          const record = usageRecord(parsed, root, since, { id, sessionId: asString(row.session_id) ?? undefined, time: row.time_created,
            fallbackId: row.usage_rowid == null ? undefined : `${table}:${row.usage_rowid}` });
          if (record && (records.get(record.id)?.ts ?? "") <= record.ts) records.set(record.id, record);
        }
      }
      return [...records.values()];
    } finally {
      db.close();
    }
  } catch {
    return;
  } finally {
    if (temporary) await rm(temporary, { recursive: true, force: true });
  }
}

export async function readUsage(options: HarnessReadUsageOptions = {}): Promise<HarnessUsageReadResult> {
  const { since = -Infinity, knownFiles = {} } = options;
  const root = resolve(process.env.HIKOO_NATIVE_OPENCODE_DIR ?? join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "opencode"));
  const targets = await collectExtraUsageTargets(root, options.extraDirs, async (profile, extra) => {
    const roots = extra ? [join(profile, "data", "opencode"), profile] : [profile];
    return (await Promise.all(roots.map(async dir => {
      const messages = join(dir, "storage", "message");
      const directory = extra || (await stat(messages).catch(() => undefined))?.isDirectory() ? messages : dir;
      return [...await walkFiles(directory, ".json"), join(dir, "opencode.db")];
    }))).flat();
  });
  const json = await scanLocalUsage(OPENCODE_TARGET_ID, targets.filter(target => target.path.endsWith(".json")), options,
    async function* (file, path, _size, target) {
      let raw: unknown;
      const text = await file.readFile("utf8");
      try { raw = JSON.parse(text); } catch { return; }
      const record = usageRecord(raw, target.root, since, { fallbackId: path });
      if (record) yield record;
    }, parserVersion);
  const { presentFiles, scannedFiles } = json;
  let batchRecords = scannedFiles.reduce((sum, file) => sum + file.records.length, 0);
  let truncated = json.truncated;
  let sqliteFailed = false, unknownSchema = false;
  for (const target of targets.filter(({ path }) => basename(path) === "opencode.db")) {
    const { path: dbPath } = target;
    const versions = await sqliteFileStats(dbPath);
    const [dbStat, walStat, shmStat] = versions;
    if (!dbStat?.isFile() || walStat && !walStat.isFile() || shmStat && !shmStat.isFile()) continue;
    const mtimeMs = Math.max(dbStat.mtimeMs, walStat?.mtimeMs ?? 0);
    const size = dbStat.size + (walStat?.size ?? 0);
    const known = knownFiles[dbPath];
    if (known?.mtimeMs === mtimeMs && known.size === size && (known.parserVersion ?? 1) === parserVersion) {
      presentFiles.push(dbPath);
      continue;
    }
    if (batchRecords >= maxBatchRecords || scannedFiles.length >= maxBatchFiles) {
      presentFiles.push(dbPath);
      truncated = true;
      continue;
    }
    const records = await readSqliteUsage(dbPath, target.root, since, versions);
    if (!records) {
      if (records === null) unknownSchema = true;
      else sqliteFailed = true;
      if (known) presentFiles.push(dbPath);
      continue;
    }
    presentFiles.push(dbPath);
    batchRecords += records.length;
    scannedFiles.push({ path: dbPath, mtimeMs, size, records: records.map(row => withLocalUsageAttribution(row, target)) });
  }
  const scannedCounts = new Map(scannedFiles.map(({ path, records }) => [path, records.length]));
  const hasRecords = presentFiles.some(path => (scannedCounts.get(path) ?? knownFiles[path]?.records ?? 1) > 0);
  const notices = unknownSchema || sqliteFailed && !truncated && !hasRecords
    ? ["检测到 OpenCode SQLite 数据库（opencode.db），当前未能读取，尚未计入其用量。"] : undefined;
  return { targetId: OPENCODE_TARGET_ID, parserVersion, presentFiles, scannedFiles, ...(truncated && { truncated }), notices };
}
