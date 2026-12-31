import { prepareTuiMcpProfile, tuiMcpUnsupported } from "@hikoo-ext/cli-tui-core";
import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import {
  HARNESS_ADAPTER_CAPABILITY,
  classifyQuotaState,
  PLUGIN_MANIFEST_VERSION,
  PLUGIN_PROTOCOL_MAJOR,
  type HarnessAdapter,
  type HarnessCapabilities,
  type HarnessHistoryResult,
  type HarnessInstallation,
  type HarnessLaunchPlan,
  type HarnessLocationOptions,
  type HarnessListModelsOptions,
  type HarnessListModelsResult,
  type HarnessListNativeSessionsOptions,
  type HarnessLoginStatus,
  type HarnessEnvironmentSpec,
  type HarnessNativeSessionSummary,
  type HarnessReadHistoryOptions,
  type HarnessReadQuotaOptions,
  type QuotaWindow,
  type HarnessSession,
  type HarnessSessionOptions,
  type HarnessTuiPrepareOptions,
  type PluginModule,
} from "@hikoo-core/ai-law-contracts";
import { buildIsolatedEnv, ensureDir, findPathExecutables, runProcess } from "@hikoo-core/ai-tide-core";
import {
  probeCliVersion,
  withAcpColdStartRetry,
  BaseHarnessAdapter, discoverStandardNativeAssets, mountHarnessSkills, adapterMethods, commonCliExtraDirs, connectAcpStdio, isConfiguredAcpMcpPermission, listAcpNativeSessions, manualQuotaReader,
  openAcpSession, readAcpHistory, serveHarnessAdapter,
  composeTuiCleanups, createTuiTempDir, prepareStandardCliTuiLaunch,
} from "@hikoo-core/ai-tide-core/adapter";
import { AntigravityAuthController, hasIsolatedAntigravityCredentials } from "./auth.js";
import { wrapAntigravityCliSession } from "./turn-evidence.js";
import { readUsage } from "./usage.js";

export const ANTIGRAVITY_CLI_TARGET_ID = "antigravity-cli" as const;

const DISPLAY_NAME = "Antigravity CLI";
const NATIVE_DIR = join(homedir(), ".gemini", "antigravity-cli");
const BINARIES = ["agy"];
const CLI_VERSION_RANGE = ">=1.5.0";
const ACP_ARGS = ["acp"];
const ANTIGRAVITY_LAZY_MCP_TOOLS = new Set(["call_mcp_tool", "list_resources", "read_resource"]);
const TERMINAL_TOOL_CALL_STATUSES = new Set(["completed", "failed", "error", "cancelled"]);
const MODEL_ARGS = ["--output-format", "json", "models"];
// Google CLI 档位规范序；parseAntigravityModels 按模型 ID 后缀聚合逐模型真实档位。
const DOCUMENTED_REASONING_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

const CAPABILITIES: HarnessCapabilities = Object.freeze<HarnessCapabilities>({
  openTui: true,
  tuiResume: true,
  releaseTier: "beta",
  quotaMode: "manual-online",
  nativeCommands: [
    { name: "compact", description: "压缩并摘要当前会话上下文以释放窗口空间", dispatch: "prompt", source: "builtin" },
    { name: "plan", description: "先调研代码并制定实现方案再执行修改", argHint: "[任务描述]", dispatch: "prompt", source: "builtin" },
    { name: "usage", description: "查看当前会话上下文占用、累计 Token 与账号配额", dispatch: "prompt", source: "builtin" },
  ],
  reasoningEfforts: DOCUMENTED_REASONING_EFFORTS,
  detect: true,
  launch: true,
  resume: true,
  interrupt: true,
  history: true,
  mcp: true,
  skills: true,
  skillInjection: "native-directory",
  permissionModes: ["read-only", "edits", "full-access"],
  modelOverride: true,
  isolatedProfile: true,
  identityLogin: true,
  subscriptionOAuth: false,
  steer: false,
  supportedModelProtocols: [],
});

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

// An undefined name is absent. A null name records conflicting claims for the same call.
type AcpToolName = string | null | undefined;

const READ_ONLY_TOOLS = new Set([
  "read_file", "view_file",
  "list_dir", "list_directory",
  "grep_search", "search_directory",
  "find_by_name", "find_file",
]);

function mergeAcpToolNames(first: AcpToolName, second: AcpToolName): AcpToolName {
  if (first === null || second === null || (first && second && first !== second)) return null;
  return first ?? second;
}

function acpToolName(toolCall: Record<string, unknown> | null): AcpToolName {
  const metaName = asString(asRecord(toolCall?._meta)?.toolName) ?? undefined;
  const directName = asString(toolCall?.name) ?? undefined;
  return mergeAcpToolNames(metaName, directName);
}

function parseAgyMcpRawInput(rawInput: unknown): Record<string, unknown> | null {
  if (typeof rawInput !== "string") return asRecord(rawInput);
  try { return asRecord(JSON.parse(rawInput)); } catch { return null; }
}

export function isConfiguredAntigravityMcpPermission(
  params: Record<string, unknown>,
  configuredServers: ReadonlySet<string>,
  fallbackRawInput?: unknown,
): boolean {
  if (configuredServers.size === 0) return false;
  const toolCall = asRecord(params.toolCall);
  const toolName = acpToolName(toolCall);
  if (!toolName) return false;
  if (isConfiguredAcpMcpPermission({ toolCall: { name: toolName } }, configuredServers)) return true;
  if (!ANTIGRAVITY_LAZY_MCP_TOOLS.has(toolName)) return false;

  const rawInput = toolCall?.rawInput;
  const input = parseAgyMcpRawInput(rawInput === undefined ? fallbackRawInput : rawInput);
  const serverName = asString(input?.ServerName);
  if (!serverName || !configuredServers.has(serverName)) return false;
  return toolName !== "call_mcp_tool" || Boolean(asString(input?.ToolName));
}

function acpToolCallKey(sessionId: unknown, toolCall: Record<string, unknown> | null): string | undefined {
  const toolCallId = asString(toolCall?.toolCallId);
  return typeof sessionId === "string" && toolCallId ? JSON.stringify([sessionId, toolCallId]) : undefined;
}

function agyEnv(environment?: HarnessListModelsOptions["environment"]) {
  const configDir = environment?.configDir ?? environment?.dataDir;
  const home = environment?.homeDir ?? environment?.env?.HOME ?? configDir ?? homedir();
  return buildIsolatedEnv(process.env, { ...environment?.env, HOME: home });
}

const quotaBucketLabels = new Map<string, { bucket: string; label: string }>([
  ["gemini-5h", { bucket: "gemini", label: "Gemini 5h" }],
  ["gemini-weekly", { bucket: "gemini", label: "Gemini 7d" }],
  ["gemini-argon-wtu-weekly", { bucket: "gemini-argon", label: "Gemini Argon 7d" }],
  ["3p-5h", { bucket: "3p", label: "Claude 5h" }],
  ["3p-weekly", { bucket: "3p", label: "Claude 7d" }],
]);

const GPT_MODEL = /^(?:openai\/)?(?:gpt|o[134](?:$|[-_])|chatgpt)/i;
const CLAUDE_MODEL = /^(?:anthropic\/)?(?:claude|sonnet|opus|haiku)(?:$|[-_])/i;

function groupModelIds(group: Record<string, unknown> | null): string[] | undefined {
  const models = group?.models;
  if (!Array.isArray(models) && typeof models !== "string") return undefined;
  const rows = Array.isArray(models) ? models : [models];
  const ids = rows.flatMap((row) => {
    if (typeof row === "string") return row.trim() ? [row.trim()] : [];
    const record = asRecord(row);
    const id = asString(record?.id) ?? asString(record?.model);
    return id ? [id] : [];
  });
  return ids.length ? ids : undefined;
}

function thirdPartyLabel(baseLabel: string, models: readonly string[] | undefined): string {
  const gptLabel = baseLabel === "Claude 5h" ? "GPT 5h" : "GPT 7d";
  const fallback = baseLabel === "Claude 5h" ? "3P 5h" : "3P 7d";
  if (!models?.length) return baseLabel;
  if (models.every(model => CLAUDE_MODEL.test(model))) return baseLabel;
  if (models.every(model => GPT_MODEL.test(model))) return gptLabel;
  return fallback;
}

function parseAgyQuota(stdout: string, checkedAt: string) {
  let reply;
  try { reply = asRecord(JSON.parse(stdout)); } catch { return null; }
  if (reply?.status && reply.status !== "SUCCESS") return null;
  const data = asRecord(asRecord(reply?.command)?.data) ?? reply;
  if (!Array.isArray(data?.groups)) return null;
  const windows = new Map<string, QuotaWindow>();
  for (const group of data.groups) {
    const info = asRecord(group);
    const rows = info?.buckets;
    if (!Array.isArray(rows)) continue;
    const models = groupModelIds(info);
    const displayedModels = models?.slice(0, 32).map(model => model.slice(0, 160));
    for (const value of rows) {
      const row = asRecord(value), key = asString(row?.id), remaining = row?.remaining_fraction;
      const meta = key && quotaBucketLabels.get(key);
      if (!key || !meta || typeof remaining !== "number" ||
          !Number.isFinite(remaining) || remaining < 0 || remaining > 1) continue;
      const reset = Date.parse(asString(row?.reset_time) ?? "");
      const label = meta.bucket === "3p" ? thirdPartyLabel(meta.label, models) : meta.label;
      windows.set(key, { key, label, bucket: meta.bucket, usedPercent: (1 - remaining) * 100,
        ...(displayedModels && { models: displayedModels }),
        ...(Number.isFinite(reset) && reset > 0 && { resetsAt: new Date(reset).toISOString() }) });
    }
  }
  const buckets = [...windows.values()];
  return buckets.length ? { source: "adapter-query" as const, checkedAt, state: classifyQuotaState({ windows: buckets }), windows: buckets } : null;
}

function resolveAgyModelQuotaBuckets(model: string): readonly string[] | undefined {
  const base = splitAntigravityModelEffort(model.trim()).model.trim();
  if (!base) return undefined;
  if (/^gemini-(?:\d+(?:\.\d+)?-)?argon(?:$|[-_])/i.test(base)) return ["gemini-argon"];
  if (/^gemini(?:$|[-_.])/i.test(base)) return ["gemini"];
  if (/^(?:claude|gpt|o[134](?:$|[-_])|chatgpt|oss-|anthropic\/|openai\/)/i.test(base)) return ["3p"];
  return undefined;
}

export function parseAntigravityCliVersion(output: string): string | null {
  if (/\b(?:codex(?:-cli)?|claude|opencode|codebuddy|trae|kimi|zcode|qoder|mcode|GitHub Copilot CLI)\b/i.test(output)) return null;
  const match = /\bv?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/.exec(output);
  return match?.[1] ?? null;
}

export function isSupportedAntigravityCliVersion(version: string): boolean {
  const [major, minor] = version.split(".").map((part) => Number.parseInt(part, 10));
  return Number.isFinite(major) && Number.isFinite(minor) && (major > 1 || (major === 1 && minor >= 5));
}

function stripAntigravityEffortLabel(label: string, effort: string): string {
  const cleaned = label
    .replace(new RegExp(`(?:\\s*[\\(\\[]\\s*${effort}\\s*[\\)\\]]|\\s*[-–—]\\s*${effort}|\\s+${effort})$`, "i"), "")
    .trim();
  return cleaned || label;
}

/** `agy --output-format json models` 将思考档位拼在模型 ID 末尾；按基础模型聚合为真实档位列表。 */
export function parseAntigravityModels(output: string): HarnessListModelsResult["models"] {
  let parsed: unknown;
  try { parsed = JSON.parse(output); } catch { return []; }
  const response = asRecord(parsed);
  const command = asRecord(response?.command);
  if (response?.status !== "SUCCESS" || command?.name !== "models") return [];
  const rows = asRecord(command.data)?.models;
  if (!Array.isArray(rows)) return [];
  const groups = new Map<string, { id: string; label?: string; efforts: Set<string> }>();
  for (const row of rows) {
    const record = asRecord(row);
    const rawId = asString(record?.id);
    if (!rawId) continue;
    const rawLabel = asString(record?.label);
    const parsedId = splitAntigravityModelEffort(rawId);
    const ambiguous = Boolean(parsedId.effort && splitAntigravityModelEffort(parsedId.model).effort);
    const baseId = ambiguous ? rawId : parsedId.model;
    const effort = ambiguous ? undefined : parsedId.effort;
    let entry = groups.get(baseId);
    if (!entry) {
      entry = { id: baseId, efforts: new Set() };
      groups.set(baseId, entry);
    }
    if (effort) {
      entry.efforts.add(effort);
      if (!entry.label && rawLabel) {
        entry.label = stripAntigravityEffortLabel(rawLabel, effort);
      }
    } else if (rawLabel) {
      entry.label = rawLabel;
    }
  }
  return [...groups.values()].map(entry => {
    const quotaBuckets = resolveAgyModelQuotaBuckets(entry.id);
    return {
      id: entry.id,
      ...(entry.label && entry.label !== entry.id ? { label: entry.label } : {}),
      reasoningEfforts: DOCUMENTED_REASONING_EFFORTS.filter((effort) => entry.efforts.has(effort)),
      ...(quotaBuckets && { quotaBuckets }),
    };
  });
}

/** 公开目录可能把档位编码进模型 ID（如 gemini-4-hydrogen-xhigh），ACP 只认基础 ID。 */
export function splitAntigravityModelEffort(model: string): { model: string; effort?: string } {
  const trimmed = model.trim();
  const lower = trimmed.toLowerCase();
  for (const effort of DOCUMENTED_REASONING_EFFORTS) {
    const suffix = `-${effort}`;
    if (trimmed.length > suffix.length && lower.endsWith(suffix)) {
      return { model: trimmed.slice(0, -suffix.length), effort };
    }
  }
  return { model: trimmed };
}

export interface AntigravityMcpRename {
  readonly from: string;
  readonly to: string;
}

function stripJsonCommentsAndTrailingCommas(raw: string): string {
  let noComments = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    const next = raw[i + 1];
    if (inString) {
      noComments += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === "\"") inString = false;
      continue;
    }
    if (ch === "\"") {
      inString = true;
      noComments += ch;
    } else if (ch === "/" && next === "/") {
      i += 1;
      while (i + 1 < raw.length && raw[i + 1] !== "\n") i += 1;
    } else if (ch === "/" && next === "*") {
      i += 1;
      while (i + 1 < raw.length && !(raw[i + 1] === "*" && raw[i + 2] === "/")) i += 1;
      i += 2;
    } else {
      noComments += ch;
    }
  }
  let out = "";
  inString = false;
  escaped = false;
  for (let i = 0; i < noComments.length; i++) {
    const ch = noComments[i];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === "\"") inString = false;
      continue;
    }
    if (ch === "\"") {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < noComments.length && /\s/.test(noComments[j])) j += 1;
      if (noComments[j] === "}" || noComments[j] === "]") continue;
    }
    out += ch;
  }
  return out;
}

/** 读取 agy 会提前占名的全局/工作区 mcp_config.json 服务器名集合（兼容注释与尾随逗号）。 */
export async function readReservedMcpServerNames(configPaths: readonly string[]): Promise<Set<string>> {
  const reserved = new Set<string>();
  for (const configPath of new Set(configPaths.filter(Boolean))) {
    const raw = await readFile(configPath, "utf8").catch(() => "");
    if (!raw.trim()) continue;
    try {
      const parsed = asRecord(JSON.parse(stripJsonCommentsAndTrailingCommas(raw.replace(/^\uFEFF/, ""))));
      const servers = asRecord(parsed?.mcpServers);
      if (!servers) continue;
      for (const name of Object.keys(servers)) {
        if (name.trim()) reserved.add(name);
      }
    } catch {
      // Ignore malformed external config files; agy will handle them independently.
    }
  }
  return reserved;
}

/** 避免 ACP 会话级 MCP 与 mcp_config.json 重名被 agy 追加随机指纹后缀，改用稳定可预测名称。 */
export function disambiguateAntigravityMcpServers(
  servers: HarnessSessionOptions["mcpServers"],
  reservedNames: ReadonlySet<string>,
): { mcpServers: HarnessSessionOptions["mcpServers"]; renames: AntigravityMcpRename[] } {
  if (!servers?.length || reservedNames.size === 0) return { mcpServers: servers, renames: [] };
  const used = new Set(reservedNames);
  for (const server of servers) {
    if (server.name && !reservedNames.has(server.name)) used.add(server.name);
  }
  const renames: AntigravityMcpRename[] = [];
  const next = servers.map((server) => {
    if (!server.name || !reservedNames.has(server.name)) return server;
    let candidate = `${server.name}-session`;
    let suffix = 2;
    while (used.has(candidate)) {
      candidate = `${server.name}-session-${suffix++}`;
    }
    used.add(candidate);
    renames.push({ from: server.name, to: candidate });
    return { ...server, name: candidate };
  });
  return { mcpServers: renames.length ? next : servers, renames };
}

export function appendAntigravityMcpMappingPrompt(
  systemPrompt: string | undefined,
  renames: readonly AntigravityMcpRename[],
): string | undefined {
  if (!renames.length) return systemPrompt;
  const block = [
    "[Hikoo MCP Server Name Mapping]",
    "In this Antigravity CLI session, the following session-bound MCP server(s) are mounted under disambiguated names to avoid colliding with global/workspace mcp_config.json entries (such as Antigravity Desktop bridges that are unbound here):",
    ...renames.map(({ from, to }) => `- "${from}" -> call MCP server "${to}" (do NOT call the unbound "${from}")`),
    "Whenever instructions or rules refer to the original server name(s) above, invoke the mapped server name(s) instead.",
  ].join("\n");
  const trimmed = systemPrompt?.trim();
  return trimmed ? `${trimmed}\n\n${block}` : block;
}

export class AntigravityCliAdapter extends BaseHarnessAdapter implements HarnessAdapter {
  readUsage(options?: Parameters<typeof readUsage>[2]) {
    return readUsage(this.targetId, resolve(process.env.HIKOO_NATIVE_ANTIGRAVITY_CLI_DIR || NATIVE_DIR), options);
  }

  protected override resolveCustomModelQuotaBuckets(model: string): readonly string[] | undefined {
    return resolveAgyModelQuotaBuckets(model);
  }
  private readonly auth = new AntigravityAuthController(ANTIGRAVITY_CLI_TARGET_ID, (environment) => agyEnv(environment));
  private readonly readOnlineQuota = manualQuotaReader(["usage", "--json"], parseAgyQuota,
    (command, args, options) => runProcess(command, args, options));

  authStart = (options: Parameters<AntigravityAuthController["start"]>[0]) => this.auth.start(options);
  authCancel = (options: Parameters<AntigravityAuthController["cancel"]>[0]) => this.auth.cancel(options);
  authLogout = (options: Parameters<AntigravityAuthController["logout"]>[0]) => this.auth.logout(options);
  onAuthEvent = (listener: Parameters<AntigravityAuthController["onEvent"]>[0]) => this.auth.onEvent(listener);

  readQuotaOffline(options: HarnessReadQuotaOptions = {}) {
    const { environment, extraDirs } = options;
    const profile = environment?.dataDir ?? environment?.configDir
      ?? (environment?.homeDir ? join(environment.homeDir, ".gemini", "antigravity-cli") : undefined)
      ?? (extraDirs?.length === 1 ? extraDirs[0] : undefined) ?? (extraDirs?.length ? undefined : NATIVE_DIR);
    if (!profile) return Promise.resolve(null);
    const selected = environment ?? (extraDirs?.length === 1 ? { configDir: profile } : undefined);
    const home = selected?.homeDir ?? selected?.env?.HOME ?? selected?.configDir ?? selected?.dataDir ?? homedir();
    const env = buildIsolatedEnv(process.env, { ...selected?.env, HOME: home });
    return this.readOnlineQuota(options, resolve(profile), env, null);
  }
  discoverNativeAssets() {
    const home = homedir();
    return discoverStandardNativeAssets({
      skillDirs: [join(home, ".agents", "skills"), join(home, ".gemini", "skills")],
      mcpFiles: [join(home, ".gemini", "config", "mcp_config.json"), join(NATIVE_DIR, "mcp.json")],
    });
  }
  readonly cliVersionRange = CLI_VERSION_RANGE;
  readonly targetId = ANTIGRAVITY_CLI_TARGET_ID;
  readonly displayName = DISPLAY_NAME;
  readonly kind = "cli" as const;
  readonly capabilities = CAPABILITIES;
  readonly loginSharing = "relogin" as const;

  async resolveLocation({ harnessDir, identityProfileDir, isolatedConfig }: HarnessLocationOptions) {
    const isolatedRoot = identityProfileDir ?? (isolatedConfig ? harnessDir : undefined);
    const isolated = Boolean(isolatedRoot);
    const homeDir = isolatedRoot ?? homedir();
    const tempBase = harnessDir ?? isolatedRoot;
    const tempDir = tempBase ? join(tempBase, "tmp") : undefined;
    return {
      nativeDir: NATIVE_DIR,
      environment: {
        homeDir,
        ...(isolated ? { dataDir: homeDir } : {}),
        ...(tempDir ? { tempDir } : {}),
        env: { HOME: homeDir, ...(tempDir ? { TMPDIR: tempDir } : {}) },
      },
    };
  }

  async shareLogin(): Promise<void> {}

  async loginStatus({ environment }: { installation?: HarnessInstallation; environment?: HarnessEnvironmentSpec } = {}): Promise<HarnessLoginStatus> {
    if (environment?.env?.GEMINI_API_KEY?.trim() || environment?.env?.GOOGLE_API_KEY?.trim()) {
      return { state: "logged-in" };
    }
    const explicitHome = environment?.homeDir ?? environment?.env?.HOME;
    if (explicitHome && resolve(explicitHome) !== resolve(homedir())) {
      return { state: (await hasIsolatedAntigravityCredentials(resolve(explicitHome))) ? "logged-in" : "logged-out" };
    }
    // Native agy may rely on macOS Keychain / Desktop auth; keep unknown when not in an isolated profile.
    return { state: "unknown" };
  }

  async discover(): Promise<HarnessInstallation[]> {
    const executables = await findPathExecutables(BINARIES, { extraDirs: commonCliExtraDirs() });
    return Promise.all(executables.map((entryPath) => this.probe(entryPath)));
  }

  async probe(entryPath: string): Promise<HarnessInstallation> {
    const target = resolve(entryPath);
    const base = { targetId: this.targetId, displayName: this.displayName, kind: this.kind, entryPath: target, configDir: NATIVE_DIR };
    const probe = await probeCliVersion(target, parseAntigravityCliVersion);
    const { version } = probe;
    if (!version) return { ...base, ...probe };
    if (!isSupportedAntigravityCliVersion(version)) {
      return { ...base, version, available: false, reason: "Supported CLI versions: " + this.cliVersionRange };
    }
    const acp = await runProcess(target, ["acp", "--help"], { timeoutMs: 4_000 });
    if (acp.timedOut) return { ...base, version, available: false, reason: "ACP_PROBE_TIMEOUT" };
    if (acp.code !== 0) return { ...base, version, available: false, reason: "ACP_UNSUPPORTED" };
    return { ...base, version, available: true };
  }

  async listModels(options: HarnessListModelsOptions): Promise<HarnessListModelsResult> {
    const result = await runProcess(resolve(options.entryPath), [...MODEL_ARGS], {
      env: agyEnv(options.environment), timeoutMs: options.timeoutMs ?? 60_000, maxOutputBytes: 256 * 1024,
    });
    if (result.code !== 0 || result.timedOut || result.stdoutTruncated) {
      return { models: [], grouping: "none", source: "cli" };
    }
    return { models: parseAntigravityModels(result.stdout), grouping: "none", source: "cli" };
  }

  async prepareLaunch(options: HarnessSessionOptions): Promise<HarnessLaunchPlan> {
    for (const dir of new Set([options.environment?.homeDir, options.environment?.configDir,
      options.environment?.dataDir, options.environment?.tempDir])) {
      if (dir) await ensureDir(dir);
    }
    const args = [...ACP_ARGS];
    const env = agyEnv(options.environment);
    return { command: resolve(options.entryPath), args, cwd: resolve(options.cwd), env };
  }

  async prepareTuiLaunch(prepareOptions: HarnessTuiPrepareOptions) {
    const { options } = prepareOptions;
    const env = agyEnv(options.environment);
    const args: string[] = [];
    if (options.nativeSessionId) args.push("--conversation", options.nativeSessionId);
    const rawModel = options.model?.trim();
    const selection = rawModel ? splitAntigravityModelEffort(rawModel) : undefined;
    const rawEffort = options.reasoningEffort?.trim();
    const effort = rawEffort && rawEffort !== "default" ? rawEffort : selection?.effort;
    if (selection) args.push("--model", selection.model);
    if (effort) args.push("--effort", effort);
    if (options.permissionMode === "read-only") args.push("--mode", "plan");
    if (options.permissionMode === "edits") args.push("--mode", "accept-edits");
    const cleanup = await prepareTuiMcpProfile(prepareOptions, join(env.HOME, ".gemini", "config", "mcp_config.json"),
      "mcpServers", undefined, servers =>
        Object.fromEntries(Object.entries(servers).map(([name, server]) => {
          if (server.type === "sse") throw tuiMcpUnsupported();
          if (server.type === "http") return [name, { serverUrl: server.url, headers: server.headers }];
          const { type, ...stdio } = server;
          return [name, stdio];
        })));
    const plan = await prepareStandardCliTuiLaunch({ prepareOptions, env, args, skillMountDir: join(env.HOME, ".agents", "skills"),
      cleanups: cleanup ? [cleanup] : [] });
    if (options.nativeSessionId || !options.systemPrompt?.trim()) return plan;
    try {
      const agent = await createTuiTempDir(await ensureDir(join(env.HOME, ".gemini", "config", "agents")));
      plan.cleanup = composeTuiCleanups(plan.cleanup ? [plan.cleanup, agent.cleanup] : [agent.cleanup]);
      const name = basename(agent.dir);
      await writeFile(join(agent.dir, "agent.md"),
        `---\nname: ${name}\ndescription: Hikoo identity\nsubagent: false\n---\n${options.systemPrompt}`, { mode: 0o600 });
      args.push("--agent", name);
      return plan;
    } catch (error) {
      await plan.cleanup?.().catch(() => {});
      throw error;
    }
  }

  async openSession(options: HarnessSessionOptions): Promise<HarnessSession> {
    return withAcpColdStartRetry(() => this.openAcpAttempt(options), { resume: options.action === "resume" });
  }

  private async openAcpAttempt(options: HarnessSessionOptions): Promise<HarnessSession> {
    const plan = await this.prepareLaunch(options);
    const cleanup = await mountHarnessSkills(join(plan.env.HOME, ".agents", "skills"), options.skills);
    const connection = await connectAcpStdio(plan, {
      onStop: cleanup, label: this.displayName, timeoutMs: options.timeoutMs ?? 20_000 })
      .catch(async error => { await cleanup(); throw error; });
    try {
      const rawModel = options.model?.trim();
      const selection = rawModel ? splitAntigravityModelEffort(rawModel) : undefined;
      const rawEffort = options.reasoningEffort?.trim();
      const effort = rawEffort && rawEffort !== "default" ? rawEffort : selection?.effort;
      const reservedMcpNames = options.mcpServers?.length
        ? await readReservedMcpServerNames([
            join(plan.env.HOME, ".gemini", "config", "mcp_config.json"),
            join(plan.cwd, ".agents", "mcp_config.json"),
          ])
        : new Set<string>();
      const { mcpServers, renames } = disambiguateAntigravityMcpServers(options.mcpServers, reservedMcpNames);
      const effectiveSystemPrompt = appendAntigravityMcpMappingPrompt(options.systemPrompt, renames);
      const configured = new Set((mcpServers ?? []).map((server) => server.name).filter(Boolean));
      const restricted = options.assessmentWorkspace || options.omitTools;
      const permissionPolicy = restricted || options.permissionMode === "read-only" ? "reject" : "allow-once";
      const { peer } = connection;
      const trackedInputs = new Map<string, { toolName: AcpToolName; rawInput: unknown }>();
      const dispose = peer.onNotification("session/update", (params) => {
        const update = asRecord(params.update);
        if (update?.sessionUpdate !== "tool_call" && update?.sessionUpdate !== "tool_call_update") return;
        const key = acpToolCallKey(params.sessionId, update);
        if (!key) return;
        const isUpdate = update.sessionUpdate === "tool_call_update";
        if (isUpdate && typeof update.status === "string" && TERMINAL_TOOL_CALL_STATUSES.has(update.status)) {
          trackedInputs.delete(key);
          return;
        }
        const previous = isUpdate ? trackedInputs.get(key) : undefined;
        const toolName = mergeAcpToolNames(previous?.toolName, acpToolName(update));
        const rawInput = update.rawInput === undefined ? previous?.rawInput : update.rawInput;
        trackedInputs.delete(key);
        if (toolName === undefined && rawInput === undefined) return;
        trackedInputs.set(key, { toolName, rawInput });
        if (trackedInputs.size > 256) trackedInputs.delete(trackedInputs.keys().next().value!);
      });
      peer.onClose(() => {
        dispose();
        trackedInputs.clear();
      });

      // Shared ACP can fill a missing name from a display title. Use the wire request for authorization.
      const originalRequest = Symbol();
      const onRequest = peer.onRequest;
      peer.onRequest = (method, handler) => onRequest.call(peer, method, method === "session/request_permission"
        ? (params, context) => handler({ ...params, [originalRequest]: params }, context)
        : handler);
      const session = await openAcpSession(connection, {
        sessionOpenTimeoutMs: options.timeoutMs ?? 75_000,
        label: this.displayName,
        targetId: this.targetId,
        cwd: plan.cwd,
        resume: options.action === "resume",
        nativeSessionId: options.nativeSessionId,
        rawMcpServers: mcpServers,
        mcpEnv: plan.env,
        mcpExtraDirs: commonCliExtraDirs(),
        systemPrompt: effectiveSystemPrompt,
        extraDirs: options.extraDirs,
        model: selection && { model: selection.model },
        reasoningEffort: effort,
        reasoningEffortConfigId: "thought_level",
        usingGateway: false,
        permissionPolicy,
        approvePermissionOnce: (params: Record<string, unknown> & { [originalRequest]?: Record<string, unknown> }) => {
          const request = params[originalRequest];
          const toolCall = asRecord(request?.toolCall);
          const key = acpToolCallKey(request?.sessionId, toolCall);
          const tracked = key ? trackedInputs.get(key) : undefined;
          const toolName = mergeAcpToolNames(acpToolName(toolCall), tracked?.toolName);
          if (!toolName) return false;
          if (!restricted && options.permissionMode === "read-only" && READ_ONLY_TOOLS.has(toolName)) return true;
          return isConfiguredAntigravityMcpPermission({
            toolCall: { name: toolName, rawInput: toolCall?.rawInput },
          }, configured, tracked?.rawInput);
        },
      }).finally(() => { peer.onRequest = onRequest; }).catch(async error => { await cleanup(); throw error; });
      return wrapAntigravityCliSession(session, { dataDir: join(plan.env.HOME, ".gemini", "antigravity-cli") });
    } catch (error) {
      await connection.stop();
      throw error;
    }
  }

  async readHistory(options: HarnessReadHistoryOptions): Promise<HarnessHistoryResult> {
    const plan = await this.prepareLaunch({ entryPath: options.entryPath, cwd: options.cwd ?? homedir(),
      action: "resume", environment: options.environment });
    return readAcpHistory(plan, { ...options, label: this.displayName });
  }

  async listNativeSessions(options: HarnessListNativeSessionsOptions): Promise<HarnessNativeSessionSummary[]> {
    const plan = await this.prepareLaunch({ entryPath: options.entryPath, cwd: options.cwd ?? homedir(),
      action: "new", environment: options.environment });
    return listAcpNativeSessions(plan, { ...options, label: this.displayName, targetId: this.targetId, filterCwdLocally: true });
  }
}

export function createAntigravityCliAdapter(): AntigravityCliAdapter {
  return new AntigravityCliAdapter();
}

export const antigravityCliAdapterPlugin: PluginModule = {
  manifest: {
    manifestVersion: PLUGIN_MANIFEST_VERSION,
    protocolMajor: PLUGIN_PROTOCOL_MAJOR,
    id: "vortex.adapter.antigravity-cli",
    name: "Antigravity CLI Adapter",
    version: createRequire(import.meta.url)("../plugin.json").version,
    description: "Harness adapter plugin for Google Antigravity CLI (agy) via ACP stdio.",
    kind: "harness-adapter",
    capabilities: [{ name: HARNESS_ADAPTER_CAPABILITY, version: 1, methods: [...adapterMethods, "adapter.session.fileSize", "adapter.tui.prepare", "adapter.tui.cleanup", "adapter.models.list", "adapter.usage.read", "adapter.quota.readOffline", "adapter.quota.resolveModelBuckets"] }],
  },
  activate(context) {
    return serveHarnessAdapter(createAntigravityCliAdapter(), context);
  },
};

export default antigravityCliAdapterPlugin;
