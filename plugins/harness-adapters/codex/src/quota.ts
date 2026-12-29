import { constants, type Stats } from "node:fs";
import { lstat, open, readdir, realpath, stat, type FileHandle } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { canUsePaidQuotaFallback, classifyQuotaState, needsSubscriptionRecheck, primaryQuotaWindowKey, UNOBSERVED_QUOTA_AT, type HarnessLaunchPlan, type HarnessQuotaUpdate,
  type HarnessReadQuotaOptions, type QuotaWindow } from "@hikoo-core/ai-law-contracts";
import { isExecutableFile, stopOwned, type JsonRpcPeer } from "@hikoo-core/ai-tide-core";
import { checkNativeSessionId } from "@hikoo-core/ai-tide-core/adapter";
import { asRecord, asString, spawnCodexAppServer } from "./app-server.js";
import { codexAuthFingerprint } from "./auth-fingerprint.js";
import { codexHistoryHome } from "./history.js";
import { buildCodexEnv } from "./launch.js";
import { FILE_AUTH, resolveCodexEntryPath } from "./location.js";

const BLOCK_BYTES = 256 * 1024;
const TAIL_BYTES = 1024 * 1024;
const MAX_LINE_BYTES = 64 * 1024;
const MAX_ROLLOUTS = 5;
const CREDITS_FALLBACK_MESSAGE = "订阅窗口已满，当前消耗付费积分";
const onlineQuotaReads = new Map<string, Promise<HarnessQuotaUpdate | null>>();

function spendControl(row: Record<string, unknown>, outer: Record<string, unknown>): boolean | undefined {
  const flags = [row.spendControlReached, row.spend_control_reached, outer.spendControlReached, outer.spend_control_reached];
  return flags.includes(true) ? true : flags.includes(false) ? false : undefined;
}

function isBlockingRateLimitReached(row: Record<string, unknown>, outer: Record<string, unknown>, allowOrdinaryFallback = false): boolean {
  for (const raw of [row.rate_limit_reached_type, row.rateLimitReachedType, outer.rate_limit_reached_type, outer.rateLimitReachedType]) {
    if (raw == null) continue;
    const value = typeof raw === "string" ? raw : asRecord(raw)?.type;
    const normalized = typeof value === "string" ? value.trim().toLowerCase() : "";
    const reached = normalized.length > 0 && normalized !== "none" && normalized !== "null";
    if (!allowOrdinaryFallback) return reached;
    if (reached && normalized !== "rate_limit_reached") return true;
  }
  return false;
}

function number(value: unknown): number | undefined {
  const parsed = typeof value === "string" && value.trim() ? Number(value) : value;
  return typeof parsed === "number" && Number.isFinite(parsed) ? parsed : undefined;
}

function resetTime(value: unknown): string | undefined {
  const numeric = number(value);
  const ms = numeric !== undefined ? numeric * (numeric < 1e12 ? 1000 : 1)
    : typeof value === "string" ? Date.parse(value) : NaN;
  const date = new Date(ms);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

function windowKey(minutes: number | undefined, fallback: string): string {
  if (!minutes || !Number.isSafeInteger(minutes) || minutes < 0) return fallback;
  if (minutes % 1440 === 0) return minutes / 1440 + "d";
  if (minutes % 60 === 0) return minutes / 60 + "h";
  return minutes + "m";
}

function readWindow(raw: unknown, fallback: string, bucket?: "spark"): QuotaWindow[] {
  const row = asRecord(raw);
  if (!row) return [];
  const used = number(row.usedPercent ?? row.used_percent);
  const resetsAt = resetTime(row.resetsAt ?? row.resets_at);
  if (used === undefined && !resetsAt) return [];
  const baseKey = windowKey(number(row.windowDurationMins ?? row.window_minutes), fallback);
  const key = bucket ? `spark-${baseKey}` : baseKey;
  const label = bucket ? `Spark ${baseKey}` : baseKey;
  return [{
    key, label,
    ...(bucket && { bucket }),
    ...(used !== undefined && { usedPercent: Math.min(100, Math.max(0, used)) }),
    ...(resetsAt && { resetsAt }),
  }];
}

function isCodexBucket(row: Record<string, unknown>): boolean {
  return [row.limitId, row.limit_id].every(id => id == null || id === "codex");
}

function isSparkBucket(row: Record<string, unknown>, id?: string): boolean {
  return [row.limitId, row.limit_id, row.limitName, row.limit_name, id]
    .some(name => typeof name === "string" && /spark|^codex_bengalfox$/i.test(name));
}

function readBucket(row: Record<string, unknown> | undefined, bucket?: "spark"): QuotaWindow[] {
  return [...readWindow(row?.primary, "5h", bucket), ...readWindow(row?.secondary, "7d", bucket)];
}

function applyBucketBlock(windows: QuotaWindow[], blocked: boolean): QuotaWindow[] {
  if (!blocked) return windows;
  const key = primaryQuotaWindowKey({ windows });
  return windows.map(window => window.key === key ? { ...window, status: "exhausted" } : window);
}

/** Maps a Codex model ID to its declared quota bucket; shared `5h`/`7d` windows always remain visible. */
export function resolveCodexModelQuotaBuckets(model: string): readonly string[] | undefined {
  const base = model.trim().toLowerCase().replace(/^openai\//, "");
  if (/(?:^spark$|-spark|^codex_bengalfox$)/.test(base)) return ["spark"];
  if (/^(?:gpt-|o[134]|codex)/.test(base)) return ["codex"];
  return undefined;
}

export function parseCodexRateLimits(raw: unknown, checkedAt = new Date().toISOString(),
  source: HarnessQuotaUpdate["source"] = "harness-event"): HarnessQuotaUpdate | null {
  const outer = asRecord(raw);
  if (!outer) return null;
  const bucketMap = asRecord(outer.rateLimitsByLimitId) ?? asRecord(outer.rate_limits_by_limit_id);
  const codex = asRecord(bucketMap?.codex);
  const nested = asRecord(outer.rateLimits ?? outer.rate_limits);
  const direct = nested ?? outer;
  const directIsSpark = isSparkBucket(direct) || isSparkBucket(outer);
  const standard = !directIsSpark && isCodexBucket(outer) && isCodexBucket(direct) ? direct : undefined;
  const mappedStandard = codex && isCodexBucket(codex) && !isSparkBucket(codex) ? codex : undefined;
  const row = nested && standard ? standard : mappedStandard ?? standard;
  const spark = Object.entries(bucketMap ?? {}).map(([id, candidate]) => {
    const bucket = asRecord(candidate);
    return bucket && isSparkBucket(bucket, id) ? bucket : undefined;
  }).find(bucket => bucket !== undefined) ?? (directIsSpark ? direct : undefined);
  const standardWindows = readBucket(row);
  const sparkWindows = readBucket(spark, "spark");
  const hasWindows = standardWindows.length > 0 || sparkWindows.length > 0;
  const credits = asRecord(row?.credits);
  const balance = number(credits?.balance);
  const unlimited = credits?.unlimited === true;
  const hasCredits = (credits?.hasCredits ?? credits?.has_credits) === true;
  const paidCreditsAvailable = (unlimited || (hasCredits && balance !== undefined && balance > 0)) ? true : undefined;
  const remaining = hasCredits && !unlimited && balance !== undefined && (hasWindows ? balance > 0 : balance >= 0)
    ? balance : undefined;
  if (!hasWindows && remaining === undefined) return null;
  // Only a full standard window can explain an ordinary Codex limit, even when Spark is also reported.
  const standardOuter = directIsSpark && row ? row : outer;
  const spendControlReached = row && spendControl(row, standardOuter);
  const standardBlocked = row !== undefined && (spendControlReached || isBlockingRateLimitReached(row, standardOuter,
    canUsePaidQuotaFallback({ windows: standardWindows, remaining, source, paidCreditsAvailable })));
  const sparkOuter = spark === direct && directIsSpark ? outer : spark ?? outer;
  const sparkBlocked = spark !== undefined && (spendControl(spark, sparkOuter) || isBlockingRateLimitReached(spark, sparkOuter));
  const windows = [...applyBucketBlock(standardWindows, standardBlocked), ...applyBucketBlock(sparkWindows, sparkBlocked)];
  const primary = primaryQuotaWindowKey({ windows });
  const resetsAt = windows.find(window => window.key === primary)?.resetsAt
    ?? windows.flatMap(window => window.resetsAt ?? []).sort()[0];
  const classified = classifyQuotaState({ windows, remaining });
  const hardBlocked = source === "runtime-error" || standardBlocked || sparkBlocked;
  const creditsFallback = !hardBlocked && canUsePaidQuotaFallback({ windows, remaining, source, paidCreditsAvailable });
  const state = hardBlocked ? "exhausted" : creditsFallback ? "low" : classified;
  const hasStandard = standardWindows.length > 0 || remaining !== undefined;
  const hasSpark = sparkWindows.length > 0;
  const updatedWindowBucket = source !== "runtime-error" && hasStandard !== hasSpark ? (hasSpark ? "spark" : null) : undefined;
  return { source, checkedAt, state, ...(spendControlReached !== undefined && { spendControlReached }),
    ...(windows.length && { windows }), ...(remaining !== undefined && { remaining, unit: "credits" }),
    ...(updatedWindowBucket !== undefined && { updatedWindowBucket }), ...(paidCreditsAvailable && { paidCreditsAvailable }),
    ...(resetsAt && { resetsAt }), ...(creditsFallback && { paidCreditsFallback: true, message: CREDITS_FALLBACK_MESSAGE }) };
}

type Rollout = { path: string; mtimeMs: number; switchedAtMs: number };

function usableRollout(info: Stats, switchedAtMs: number): boolean {
  const createdAt = info.birthtimeMs > 0 ? info.birthtimeMs : info.mtimeMs;
  return info.isFile() && info.mtimeMs >= switchedAtMs && createdAt >= switchedAtMs;
}

async function rolloutFiles(dir: string, suffix: string, switchedAtMs: number, candidates: Rollout[] = []): Promise<Rollout[]> {
  const info = await lstat(dir).catch(() => undefined);
  if (!info?.isDirectory()) return candidates;
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.isDirectory()) await rolloutFiles(join(dir, entry.name), suffix, switchedAtMs, candidates);
  }
  const files = await Promise.all(entries.flatMap(entry => {
    if (!entry.isFile() || !entry.name.startsWith("rollout-") || !entry.name.endsWith(suffix)) return [];
    const path = join(dir, entry.name);
    return lstat(path).then(info => usableRollout(info, switchedAtMs)
      ? { path, mtimeMs: info.mtimeMs, switchedAtMs } : null, () => null);
  }));
  for (const file of files) if (file) candidates.push(file);
  return candidates;
}

function parseQuotaLine(line: Buffer, mtimeMs: number, nowMs: number): HarnessQuotaUpdate | null {
  if (line.length > MAX_LINE_BYTES || !line.includes("token_count")) return null;
  try {
    const row = asRecord(JSON.parse(line.toString("utf8")));
    const payload = asRecord(row?.payload) ?? row;
    if (payload?.type !== "token_count") return null;
    const time = typeof row?.timestamp === "string" ? Date.parse(row.timestamp) : NaN;
    const checkedAt = new Date(Math.min(Number.isFinite(time) ? time : mtimeMs, nowMs)).toISOString();
    return parseCodexRateLimits(payload, checkedAt);
  } catch { return null; }
}

async function readTail(file: FileHandle, nowMs: number, switchedAtMs: number): Promise<HarnessQuotaUpdate | null> {
  const stat = await file.stat();
  if (!usableRollout(stat, switchedAtMs)) return null;
  const bytes = Buffer.allocUnsafe(Math.min(stat.size, TAIL_BYTES));
  const position = stat.size - bytes.length;
  let start = bytes.length, lineEnd = bytes.length;
  while (start > 0) {
    const end = start;
    start = Math.max(0, start - BLOCK_BYTES);
    for (let offset = start; offset < end;) {
      const { bytesRead } = await file.read(bytes, offset, end - offset, position + offset);
      if (!bytesRead) return null;
      offset += bytesRead;
    }
    for (let offset = end - 1; offset >= start; offset--) {
      if (bytes[offset] !== 10) continue;
      const quota = parseQuotaLine(bytes.subarray(offset + 1, lineEnd), stat.mtimeMs, nowMs);
      if (quota && Date.parse(quota.checkedAt) >= switchedAtMs) return quota;
      lineEnd = offset;
    }
  }
  const first = position === 0 ? parseQuotaLine(bytes.subarray(0, lineEnd), stat.mtimeMs, nowMs) : null;
  return first && Date.parse(first.checkedAt) >= switchedAtMs ? first : null;
}

export function quotaReadRejection(error: unknown): HarnessQuotaUpdate | null {
  const response = asRecord(error);
  const details = asRecord(response?.details);
  const data = asRecord(response?.data);
  const rows = [response, details, data];
  const hasStatus = (code: number) => rows.some(row => row?.status === code || row?.statusCode === code);
  const message = [
    asString(response?.message),
    asString(details?.message),
    asString(details?.code),
    asString(data?.message),
    asString(data?.code),
  ].filter((part): part is string => Boolean(part)).join(" ");
  const authRejected = hasStatus(401)
    || /(?:^|[\s:({["'])(?:401\b|token_expired\b|invalid_token\b|unauthorized\b|authentication\s+token\s+(?:has\s+|is\s+)?expired\b|not\s+logged\s+in\b|login\s+required\b|authentication\s+required\b)/i.test(message);
  if (authRejected) {
    return {
      state: "unknown",
      source: "adapter-query",
      checkedAt: new Date().toISOString(),
      errorKind: "auth",
      message: "Authentication token expired. Please sign in again.",
    };
  }
  const rateLimited = /^429(?=$|\s*[:{])|^rate limit$|\b(?:too many requests|rate[ _-]limit(?:ed|[ _-](?:exceeded|reached|error))|(?:HTTP(?:\/[\d.]+)?|status(?: code)?|(?:API )?error)[: ]+429)\b/i;
  if (!hasStatus(429) && !rateLimited.test(message)) return null;
  return { state: "exhausted", source: "runtime-error", checkedAt: new Date().toISOString(), message: "Rate limited" };
}

async function isDirectory(path: string): Promise<boolean> {
  return (await stat(path).catch(() => undefined))?.isDirectory() === true;
}

function isAbsolutePath(path: unknown): path is string {
  return typeof path === "string" && isAbsolute(path);
}

type CodexAuth = Awaited<ReturnType<typeof codexAuthFingerprint>>;
const lastSubscriptionCheck = new Map<string, number>();

export async function readCodexOnlineQuota(peer: JsonRpcPeer, auth: CodexAuth, manual: boolean, deadline: number) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) return null;
  const quota = await peer.call("account/rateLimits/read", {}, remaining).then(
    raw => parseCodexRateLimits(raw, undefined, "adapter-query"), quotaReadRejection,
  );
  const now = Date.now();
  if (quota?.source === "adapter-query" && !quota.errorKind && auth && needsSubscriptionRecheck(auth.subscription?.subscriptionExpiresAt, now)
      && now < deadline && (manual || now - (lastSubscriptionCheck.get(auth.fingerprint) ?? -Infinity) >= 20 * 60_000)) {
    lastSubscriptionCheck.set(auth.fingerprint, now);
    try { await peer.call("account/read", { refreshToken: true }, deadline - now); }
    catch { return { ...quota, ...auth.subscription }; }
  }
  return quota;
}

async function readAppServerQuota(launch: HarnessLaunchPlan, timeoutMs: number, auth: CodexAuth, manual: boolean): Promise<HarnessQuotaUpdate | null> {
  if (timeoutMs <= 0) return null;
  const deadline = Date.now() + timeoutMs;
  const connection = await spawnCodexAppServer({ launch, configuredMcpServers: new Set(), timeoutMs }).catch(() => null);
  if (!connection) return null;
  const { child, peer } = connection;
  try {
    return await readCodexOnlineQuota(peer, auth, manual, deadline);
  } catch {
    return null;
  } finally {
    peer.close();
    await stopOwned(child).catch(() => undefined);
  }
}

export async function readCodexOfflineQuota(
  options: HarnessReadQuotaOptions = {}, internal?: { timeoutMs?: number },
): Promise<HarnessQuotaUpdate | null> {
  const { nativeSessionId, extraDirs, expectedFingerprint, entryPath, manual, allowOnline } = options;
  const onlineRequested = nativeSessionId === undefined && (manual === true || allowOnline === true);
  const canQueryOnline = onlineRequested && isAbsolutePath(entryPath);
  let { environment } = options;
  if (canQueryOnline && environment) {
    const { configDir, homeDir, env } = environment;
    if ([configDir, homeDir, env?.CODEX_HOME].some(dir => dir !== undefined && !isAbsolutePath(dir))) return null;
    if (![homeDir, configDir, env?.CODEX_HOME, env?.HOME].some(isAbsolutePath)) environment = undefined;
  }
  const defaultDir = environment ? codexHistoryHome(environment) : process.env.CODEX_HOME || codexHistoryHome();
  const auth = environment || extraDirs === undefined || expectedFingerprint !== undefined
    ? await codexAuthFingerprint(defaultDir) : null;
  if (expectedFingerprint !== undefined && auth?.fingerprint !== expectedFingerprint) return null;

  const readOfflineRollouts = async (): Promise<HarnessQuotaUpdate | null> => {
    const dirs = [...(environment || extraDirs === undefined ? [defaultDir] : []), ...extraDirs ?? []];
    const suffix = nativeSessionId === undefined ? ".jsonl" : "-" + checkNativeSessionId(nativeSessionId) + ".jsonl";
    const roots = [...new Set(dirs.filter(isAbsolute).map(dir => resolve(dir)))];
    const rollouts = (await Promise.all(roots.map(async root => {
      const localAuth = root === resolve(defaultDir) ? auth : auth && await codexAuthFingerprint(root);
      if (auth && localAuth?.fingerprint !== auth.fingerprint) return [];
      const files = await rolloutFiles(join(root, "sessions"), suffix, Math.max(auth?.switchedAtMs ?? 0, localAuth?.switchedAtMs ?? 0));
      return files.map(file => ({ ...file, root }));
    }))).flat();
    const candidates = rollouts.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, MAX_ROLLOUTS);
    const nowMs = Date.now();
    for (const { path, root, switchedAtMs } of candidates) {
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => undefined);
      if (!file) continue;
      try {
        const quota = await readTail(file, nowMs, switchedAtMs);
        if (!quota) continue;
        if (!auth) return quota;
        const live = await codexAuthFingerprint(defaultDir);
        if (live?.fingerprint !== auth.fingerprint || live.switchedAtMs !== auth.switchedAtMs) return null;
        const local = root === resolve(defaultDir) ? live : await codexAuthFingerprint(root);
        if (local?.fingerprint !== live.fingerprint || local.switchedAtMs > switchedAtMs) continue;
        return { ...quota, accountFingerprint: live.fingerprint, ...live.subscription };
      } finally { await file.close(); }
    }
    return null;
  };

  if (canQueryOnline && (environment || extraDirs === undefined) && isAbsolutePath(defaultDir)) {
    const command = resolveCodexEntryPath(entryPath);
    const profile = resolve(defaultDir);
    if (await isExecutableFile(command) && await isDirectory(profile)) {
      const canonicalProfile = await realpath(profile).catch(() => profile);
      const key = JSON.stringify([canonicalProfile, options.generation ?? 0, auth?.fingerprint]);
      let query = onlineQuotaReads.get(key);
      if (!query) {
        query = (async () => {
          let cwd = profile;
          for (const dir of [environment?.homeDir, environment?.configDir, environment?.env?.HOME]) {
            if (dir && await isDirectory(dir)) {
              cwd = dir;
              break;
            }
          }
          const env = { ...buildCodexEnv({ entryPath, cwd, environment, action: "new" }), CODEX_HOME: profile };
          const args = ["app-server"];
          const explicitHome = environment?.configDir ?? environment?.homeDir;
          if (explicitHome) {
            args.push("-c", FILE_AUTH, "-c", "sqlite_home=" + JSON.stringify(resolve(environment?.dataDir ?? profile)),
              "-c", "log_dir=" + JSON.stringify(join(profile, "log")));
          }

          return readAppServerQuota({ command, args, cwd, env }, internal?.timeoutMs ?? 10_000, auth, manual === true);
        })().finally(() => { onlineQuotaReads.delete(key); });
        onlineQuotaReads.set(key, query);
      }
      const quota = await query;
      const liveProfile = await realpath(profile).catch(() => profile);
      if (liveProfile !== canonicalProfile) return null;
      if (quota) {
        const live = await codexAuthFingerprint(profile);
        if (!auth) return live === null ? quota : null;
        return live?.fingerprint === auth.fingerprint && live.switchedAtMs === auth.switchedAtMs
          ? { ...quota, accountFingerprint: live.fingerprint, ...live.subscription } : null;
      }
    }
  }

  const fallback = !onlineRequested || manual ? await readOfflineRollouts() : null;
  if (fallback) return onlineRequested ? { ...fallback, stale: true, errorKind: "transient" } : fallback;
  if (!auth?.subscription?.subscriptionExpiresAt) return null;
  const live = await codexAuthFingerprint(defaultDir);
  return live?.fingerprint === auth.fingerprint && live.switchedAtMs === auth.switchedAtMs && live.subscription?.subscriptionExpiresAt
    ? { state: "unknown", source: "adapter-query", checkedAt: UNOBSERVED_QUOTA_AT, accountFingerprint: live.fingerprint, ...live.subscription }
    : null;
}
