import { prepareTuiMcpProfile, geminiMcpServers } from "@hikoo-ext/cli-tui-core";
import { createRequire } from "node:module";
import { readUsage } from "./usage.js";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  HARNESS_ADAPTER_CAPABILITY,
  PLUGIN_MANIFEST_VERSION,
  PLUGIN_PROTOCOL_MAJOR,
  type HarnessAdapter,
  type HarnessCapabilities,
  type HarnessHistoryResult,
  type HarnessInstallation,
  type HarnessLaunchPlan,
  type HarnessListNativeSessionsOptions,
  type HarnessNativeSessionSummary,
  type HarnessReadHistoryOptions,
  type HarnessSession,
  type HarnessSessionOptions,
  type HarnessTuiPrepareOptions,
  type PluginModule,
} from "@hikoo-core/ai-law-contracts";
import { ensureDir, findPathExecutables, resolveWindowsCmdShim, runProcess } from "@hikoo-core/ai-tide-core";
import {
  probeCliVersion,
  DEFAULT_ACP_SESSION_OPEN_TIMEOUT_MS, withAcpColdStartRetry,
  discoverStandardNativeAssets, gatewayBaseUrl, mountHarnessSkills, adapterMethods, connectAcpStdio, mergeNativeSessionLists, listAcpNativeSessions, openAcpSession, readAcpHistory,
  serveHarnessAdapter,
  prepareStandardCliTuiLaunch,
} from "@hikoo-core/ai-tide-core/adapter";
import { QwenAuthController } from "./auth.js";
import { listQwenModels, qwenLocation, qwenLoginStatus, readJsonObjectStatus, shareQwenLogin } from "./location.js";
import { nativeQwenHome, QWEN_CODE_TARGET_ID, qwenEnv, qwenExtraDirs } from "./shared.js";

import { discoverQwenProjectCwds, findQwenTranscriptFile, locateQwenArchive, qwenArchiveRoots } from "./archive.js";

export { QWEN_CODE_TARGET_ID };

const CLI_VERSION_RANGE = ">=0.29.0";

const QWEN_CAPABILITIES: HarnessCapabilities = Object.freeze<HarnessCapabilities>({
  openTui: true,
  tuiResume: true,
  releaseTier: "ga",
  nativeCommands: [
    { name: "compress", description: "压缩并摘要当前对话历史以释放上下文窗口", dispatch: "prompt", source: "builtin" },
    { name: "init", description: "分析项目目录并生成 QWEN.md 上下文引导文件", dispatch: "prompt", source: "builtin" },
    { name: "summary", description: "根据当前会话生成项目摘要", argHint: "[输出路径]", dispatch: "prompt", source: "builtin" },
    { name: "stats", description: "查看当前会话的 Token 消耗与统计信息", dispatch: "prompt", source: "builtin" },
    { name: "context", description: "查看当前上下文窗口占用明细", dispatch: "prompt", source: "builtin" },
    { name: "diff", description: "查看工作区文件变更差异", dispatch: "prompt", source: "builtin" },
    { name: "btw", description: "在不干扰当前主线任务的情况下发起旁路提问", argHint: "<问题>", dispatch: "prompt", source: "builtin" },
    { name: "memory", description: "查看或管理项目记忆内容", argHint: "[show|add|refresh]", dispatch: "prompt", source: "builtin" },
    { name: "doctor", description: "诊断 Qwen Code 运行环境与配置健康状态", dispatch: "prompt", source: "builtin" },
    { name: "export", description: "导出当前会话内容", dispatch: "prompt", source: "builtin" },
    { name: "skills", description: "查看当前可用的 Skills 列表", dispatch: "prompt", source: "builtin" },
    { name: "bug", description: "生成问题排查与反馈报告", dispatch: "prompt", source: "builtin" },
    { name: "status", description: "显示版本、认证与环境状态信息", dispatch: "prompt", source: "builtin" },
  ],
  detect: true,
  launch: true,
  resume: true,
  interrupt: true,
  history: true,
  mcp: true,
  skills: true,
  skillInjection: "native-directory",
  modelOverride: true,
  permissionModes: ["read-only", "edits", "full-access"],
  reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
  isolatedProfile: true,
  identityLogin: true,
  subscriptionOAuth: false,
  steer: false,
  supportedModelProtocols: ["openai-chat", "openai-responses", "anthropic-messages"],
});

export function parseQwenCodeVersion(output: string): string | null {
  if (/\b(?:codex(?:-cli)?|claude|opencode|codebuddy|trae|kimi|zcode|git\s+version|node\.js|GitHub Copilot CLI)\b/i.test(output)) {
    return null;
  }
  const match = /\bv?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/.exec(output);
  return match?.[1] ?? null;
}

export function isSupportedQwenVersion(version: string): boolean {
  const [major, minor] = version.split(".").map((n) => Number.parseInt(n, 10));
  return Number.isFinite(major) && Number.isFinite(minor) && (major > 0 || minor >= 29);
}

export function isSupportedQwenHelp(helpOutput: string): boolean {
  return (
    /\bqwen\b/i.test(helpOutput) &&
    /(?:^|\s)--acp(?:\s|,|$)/m.test(helpOutput) &&
    /(?:^|\s)--append-system-prompt(?:\s|,|$)/m.test(helpOutput) &&
    /(?:^|\s)--auth-type(?:\s|,|$)/m.test(helpOutput) &&
    /(?:^|\s)--(?:include-directories|add-dir)(?:\s|,|$)/m.test(helpOutput)
  );
}

const QWEN_MAX_TOOL_NAME_LENGTH = 63;
const QWEN_HASH_SUFFIX_LENGTH = 8; // `_${7-char base36 FNV-1a}`
const QWEN_TRUNCATED_HEAD_LENGTH = QWEN_MAX_TOOL_NAME_LENGTH - QWEN_HASH_SUFFIX_LENGTH;
// Only verbatim provider-safe server names without `__` or trailing `_` preserve an unambiguous
// `mcp__<server>__` boundary inside Qwen's 55-char head window.
const UNAMBIGUOUS_QWEN_SERVER_NAME_RE = /^[A-Za-z0-9-]+(?:_[A-Za-z0-9-]+)*$/;

/**
 * Allows single-turn approval ONLY for tools whose registered name uniquely and losslessly attributes
 * the call to a host-configured MCP server (preserving the complete `mcp__<server>__` boundary).
 * A hashed name must retain its entire server boundary before the hash.
 */
export function isConfiguredQwenMcpPermission(
  params: Record<string, unknown>,
  configuredServers: ReadonlySet<string>,
): boolean {
  if (configuredServers.size === 0) return false;
  const toolCall = params.toolCall;
  if (!toolCall || typeof toolCall !== "object" || Array.isArray(toolCall)) return false;
  const meta = (toolCall as Record<string, unknown>)._meta;
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return false;
  const toolName = (meta as Record<string, unknown>).toolName;
  if (typeof toolName !== "string" || !toolName.startsWith("mcp__") || toolName.length > QWEN_MAX_TOOL_NAME_LENGTH) return false;
  const hasHashSuffix = /_[a-z0-9]{7}$/.test(toolName);
  const mayBeTruncated = toolName.length === QWEN_MAX_TOOL_NAME_LENGTH && hasHashSuffix;

  for (const server of configuredServers) {
    if (!UNAMBIGUOUS_QWEN_SERVER_NAME_RE.test(server)) continue;
    const prefix = `mcp__${server}__`;
    if (mayBeTruncated && prefix.length > QWEN_TRUNCATED_HEAD_LENGTH) continue;
    // A local server with punctuation (e.g. `foo.bar`) normalizes to `mcp__foo_bar__<tool>_<7-char-hash>`
    // even when shorter than 63 chars; fail closed if the server name contains `_` and toolName carries a hash suffix.
    if (hasHashSuffix && server.includes("_")) continue;
    if (
      toolName.startsWith(prefix) &&
      toolName.length > prefix.length &&
      !toolName.slice(prefix.length).startsWith("_")
    ) {
      return true;
    }
  }
  return false;
}

function buildConfiguredMcpServerNames(mcpServers: HarnessSessionOptions["mcpServers"]): Set<string> {
  const names = new Set<string>();
  for (const server of mcpServers ?? []) {
    if (!server.name) continue;
    names.add(server.name);
  }
  return names;
}

function systemQwenSettingsPath(env: Record<string, string>): string {
  const override = env.QWEN_CODE_SYSTEM_SETTINGS_PATH?.trim() || process.env.QWEN_CODE_SYSTEM_SETTINGS_PATH?.trim();
  if (override) return override;
  if (process.platform === "darwin") return "/Library/Application Support/QwenCode/settings.json";
  if (process.platform === "win32") return "C:\\ProgramData\\qwen-code\\settings.json";
  return "/etc/qwen-code/settings.json";
}

interface QwenLayerApproval {
  parseError: boolean;
  explicitMode?: string;
  autoAccept?: boolean;
}

async function readQwenApprovalFromFile(filePath: string): Promise<QwenLayerApproval> {
  const result = await readJsonObjectStatus(filePath);
  if (result.status === "missing") return { parseError: false };
  if (result.status === "invalid") return { parseError: true };
  const doc = result.doc;
  const tools = doc.tools && typeof doc.tools === "object" && !Array.isArray(doc.tools)
    ? (doc.tools as Record<string, unknown>)
    : undefined;
  const rawExplicit =
    (typeof tools?.approvalMode === "string" ? tools.approvalMode : undefined) ??
    (typeof doc.approvalMode === "string" ? doc.approvalMode : undefined);
  const explicitMode = rawExplicit?.trim() || undefined;
  const autoAccept = typeof tools?.autoAccept === "boolean" ? tools.autoAccept : undefined;
  return { parseError: false, explicitMode, autoAccept };
}

async function readEffectiveQwenApprovalMode(plan: HarnessLaunchPlan): Promise<string | undefined> {
  // Qwen 0.29.2 resolves settings layers as system > project > user.
  // Explicit `approvalMode` from any layer takes precedence over fallback `tools.autoAccept`.
  const layers = [
    await readQwenApprovalFromFile(systemQwenSettingsPath(plan.env)),
    await readQwenApprovalFromFile(join(plan.cwd, ".qwen", "settings.json")),
    await readQwenApprovalFromFile(join(plan.env.QWEN_HOME || nativeQwenHome(), "settings.json")),
  ];
  for (const layer of layers) {
    if (layer.parseError) return undefined;
    if (layer.explicitMode) return layer.explicitMode;
  }
  for (const layer of layers) {
    if (layer.autoAccept !== undefined) {
      // Qwen 0.29.2 defines tools.autoAccept as auto-approving safe tools ("auto"), never "yolo".
      return layer.autoAccept ? "auto" : undefined;
    }
  }
  return undefined;
}

function resolveTargetModel(options: HarnessSessionOptions): { provider?: string; model: string } | undefined {
  const raw =
    options.model?.trim() ||
    options.modelEndpoint?.defaultModelId?.trim() ||
    options.modelEndpoint?.models?.[0]?.id?.trim();
  if (!raw) return undefined;
  return {
    provider: options.modelEndpoint?.providerId?.trim() || undefined,
    model: raw,
  };
}

export class QwenCodeAdapter implements HarnessAdapter {
  readUsage(options?: Parameters<typeof readUsage>[2]) {
    return readUsage(this.targetId, nativeQwenHome(), options);
  }
  discoverNativeAssets() {
    const nativeDir = nativeQwenHome();
    return discoverStandardNativeAssets({
      skillDirs: [join(nativeDir, "skills"), join(homedir(), ".agents", "skills")],
      mcpFiles: [join(nativeDir, "settings.json"), join(nativeDir, "mcp.json")],
      pluginDirs: [join(nativeDir, "extensions")],
    });
  }
  readonly cliVersionRange = CLI_VERSION_RANGE;
  listModels = listQwenModels;
  readonly targetId = QWEN_CODE_TARGET_ID;
  readonly displayName = "Qwen Code";
  readonly kind = "cli" as const;
  readonly capabilities = { ...QWEN_CAPABILITIES, workspaceSandboxLaunch: true };
  readonly loginSharing = "link" as const;

  private readonly auth = new QwenAuthController();
  resolveLocation = qwenLocation;
  shareLogin = shareQwenLogin;
  loginStatus = qwenLoginStatus;
  authStart = (options: Parameters<QwenAuthController["start"]>[0]) => this.auth.start(options);
  authCancel = (options: Parameters<QwenAuthController["cancel"]>[0]) => this.auth.cancel(options);
  authLogout = (options: Parameters<QwenAuthController["logout"]>[0]) => this.auth.logout(options);
  onAuthEvent = (listener: Parameters<QwenAuthController["onEvent"]>[0]) => this.auth.onEvent(listener);

  async discover(): Promise<HarnessInstallation[]> {
    const executables = await findPathExecutables(["qwen", "qwen-code"], { extraDirs: qwenExtraDirs() });
    return Promise.all(executables.map((entryPath) => this.probe(entryPath)));
  }

  async probe(entryPath: string): Promise<HarnessInstallation> {
    const target = resolve(entryPath);
    const base = { targetId: this.targetId, displayName: this.displayName, kind: this.kind, entryPath: target };
    const probe = await probeCliVersion(target, parseQwenCodeVersion);
    const { version } = probe;
    if (!version) return { ...base, ...(probe.available && { configDir: nativeQwenHome() }), ...probe };
    if (!isSupportedQwenVersion(version)) {
      return {
        ...base,
        version,
        available: false,
        reason: "Supported CLI versions: " + this.cliVersionRange,
      };
    }
    const help = await runProcess(target, ["--help"], { timeoutMs: 5_000 });
    const helpText = `${help.stdout}\n${help.stderr}`;
    if (help.code !== 0 || !isSupportedQwenHelp(helpText)) {
      return {
        ...base,
        version,
        available: false,
        reason: help.timedOut
          ? "HELP_PROBE_TIMEOUT"
          : "Executable is not a supported Qwen Code CLI with --acp, --auth-type, --append-system-prompt, and --include-directories support.",
      };
    }
    return {
      ...base,
      version,
      available: true,
      configDir: nativeQwenHome(),
    };
  }

  async prepareLaunch(options: HarnessSessionOptions, interactive = false): Promise<HarnessLaunchPlan> {
    const environment = options.environment;
    for (const dir of new Set([
      environment?.homeDir,
      environment?.configDir,
      environment?.dataDir,
      environment?.stateDir,
      environment?.cacheDir,
      environment?.tempDir,
      environment?.env?.QWEN_RUNTIME_DIR,
    ])) {
      if (dir) await ensureDir(dir);
    }

    const env = qwenEnv(environment);
    if (options.action === "resume" && options.nativeSessionId) {
      const archive = await locateQwenArchive(options.environment, options.cwd, options.nativeSessionId);
      if (archive) env.QWEN_RUNTIME_DIR = archive.root;
    }
    const targetModel = resolveTargetModel(options);
    const endpoint = options.modelEndpoint;
    const args = interactive ? [] : ["--acp"];

    if (endpoint) {
      if (endpoint.protocol === "anthropic-messages") {
        args.push("--auth-type", "anthropic");
        env.ANTHROPIC_API_KEY = endpoint.apiKey;
        if (endpoint.baseUrl) env.ANTHROPIC_BASE_URL = gatewayBaseUrl(endpoint.baseUrl, false);
        if (targetModel?.model) env.ANTHROPIC_MODEL = targetModel.model;
      } else {
        args.push("--auth-type", endpoint.protocol === "openai-responses" ? "openai-responses" : "openai");
        env.OPENAI_API_KEY = endpoint.apiKey;
        if (endpoint.baseUrl) env.OPENAI_BASE_URL = gatewayBaseUrl(endpoint.baseUrl, true);
        if (targetModel?.model) env.OPENAI_MODEL = targetModel.model;
      }
    }

    if (targetModel?.model) {
      args.push("--model", targetModel.model);
    }
    if (options.systemPrompt?.trim()) {
      args.push("--append-system-prompt", options.systemPrompt.trim());
    }
    if (options.extraDirs?.length) {
      for (const dir of options.extraDirs) {
        args.push("--include-directories", resolve(dir));
      }
    }

    const entry = resolve(options.entryPath);
    const { HIKOO_SANDBOX_EXEC: launcher, HIKOO_SANDBOX_WRITE_BOUNDARY: _writeBoundary, HIKOO_SANDBOX_TMP_ROOT: _tempRoot, ...childEnv } = env;
    if (interactive) return { command: entry, args, cwd: resolve(options.cwd), env: childEnv };
    const shim = await resolveWindowsCmdShim(entry, { env: childEnv });
    const command = shim?.command ?? entry;
    if (shim) args.unshift(...shim.argsPrefix);
    if (shim?.env) for (const [key, value] of Object.entries(shim.env)) {
      if (value !== undefined) childEnv[key] = value;
    }
    return { command: launcher ?? command, args: launcher ? [command, ...args] : args, cwd: resolve(options.cwd), env: childEnv };
  }

  private async prepareOfflineHistoryPlan(options: {
    entryPath: string;
    cwd?: string;
    environment?: HarnessSessionOptions["environment"];
  }): Promise<HarnessLaunchPlan> {
    const env = qwenEnv(options.environment);
    const args = ["--acp"];
    const status = options.environment
      ? await this.loginStatus({ environment: options.environment }).catch(() => ({ state: "logged-out" as const }))
      : { state: "logged-out" as const };
    if (status.state !== "logged-in") {
      args.push("--auth-type", "openai", "--model", "offline-history");
      env.OPENAI_API_KEY = "hikoo-offline-history";
      env.OPENAI_BASE_URL = "http://127.0.0.1:1/v1";
      env.OPENAI_MODEL = "offline-history";
    }
    return {
      command: resolve(options.entryPath),
      args,
      cwd: resolve(options.cwd ?? homedir()),
      env,
    };
  }

  async prepareTuiLaunch(prepareOptions: HarnessTuiPrepareOptions) {
    const { options } = prepareOptions;
    const { env, args } = await this.prepareLaunch(options, true);
    if (options.nativeSessionId) args.push("--resume", options.nativeSessionId);
    const permission = options.permissionMode ?? "inherit";
    const mode = { inherit: undefined, "read-only": "plan", edits: "auto-edit", "full-access": "yolo" }[permission];
    if (mode) args.push("--approval-mode", mode);
    const cleanup = await prepareTuiMcpProfile(prepareOptions, join(env.QWEN_HOME ?? join(env.HOME, ".qwen"), "settings.json"),
      "mcpServers", options.environment?.env?.QWEN_HOME, geminiMcpServers);
    return prepareStandardCliTuiLaunch({ prepareOptions, env, args, skillMountDir: join(env.QWEN_HOME ?? join(env.HOME, ".qwen"), "skills"),
      cleanups: cleanup ? [cleanup] : [] });
  }

  async openSession(options: HarnessSessionOptions): Promise<HarnessSession> {
    return withAcpColdStartRetry(() => this.openAcpAttempt(options), { resume: options.action === "resume" });
  }

  private async openAcpAttempt(options: HarnessSessionOptions): Promise<HarnessSession> {
    const plan = await this.prepareLaunch(options);
    const configuredMcpServers = buildConfiguredMcpServerNames(options.mcpServers);
    const restricted = Boolean(options.assessmentWorkspace || options.omitTools);
    const permissionMode = restricted ? undefined : options.permissionMode;
    const mode = permissionMode && permissionMode !== "inherit"
      ? { "read-only": "plan", edits: "auto", "full-access": "yolo" }[permissionMode]
      : await readEffectiveQwenApprovalMode(plan);
    const cleanup = await mountHarnessSkills(join(plan.env.QWEN_HOME ?? join(plan.env.HOME, ".qwen"), "skills"), options.skills);
    const connection = await connectAcpStdio(plan, {
      onStop: cleanup,
      label: this.displayName,
      timeoutMs: options.timeoutMs ?? 15_000,
    }).catch(async error => { await cleanup(); throw error; });
    return openAcpSession(connection, {
      sessionOpenTimeoutMs: options.timeoutMs ?? DEFAULT_ACP_SESSION_OPEN_TIMEOUT_MS,
      label: this.displayName,
      targetId: this.targetId,
      cwd: plan.cwd,
      resume: options.action === "resume",
      nativeSessionId: options.nativeSessionId,
      rawMcpServers: options.mcpServers,
      mcpEnv: plan.env,
      mcpExtraDirs: qwenExtraDirs(),
      model: resolveTargetModel(options),
      reasoningEffort: options.reasoningEffort,
      mode,
      requireMode: Boolean(permissionMode && permissionMode !== "inherit"),
      usingGateway: Boolean(options.modelEndpoint),
      approvePermissionOnce: (params) => isConfiguredQwenMcpPermission(params, configuredMcpServers),
      locateFile: nativeId => findQwenTranscriptFile({ ...options.environment, env: plan.env }, plan.cwd, nativeId),
    });
  }

  async readHistory(options: HarnessReadHistoryOptions): Promise<HarnessHistoryResult> {
    const plan = await this.prepareOfflineHistoryPlan(options);
    const archive = await locateQwenArchive(options.environment, options.cwd, options.nativeSessionId);
    if (archive) {
      plan.env.QWEN_RUNTIME_DIR = archive.root;
      if (!options.cwd) plan.cwd = archive.cwd;
    }
    return readAcpHistory(plan, {
      ...options,
      label: this.displayName,
    });
  }

  async listNativeSessions(options: HarnessListNativeSessionsOptions): Promise<HarnessNativeSessionSummary[]> {
    const plan = await this.prepareOfflineHistoryPlan(options);
    const roots = await qwenArchiveRoots(options.environment, plan.cwd, options.cwd);
    const scanned = await Promise.all(
      roots.map(async (root) => ({
        root,
        cwds: await discoverQwenProjectCwds(root, options.cwd, { includeFilterRoot: false }),
      })),
    );
    const active = scanned.filter((entry) => entry.cwds.length > 0);
    const targets = active.length > 0
      ? active
      : [{ root: roots[0]!, cwds: [options.cwd ? resolve(options.cwd) : plan.cwd] }];
    const lists = await Promise.all(
      targets.map(({ root, cwds }) =>
        listAcpNativeSessions({ ...plan, env: { ...plan.env, QWEN_RUNTIME_DIR: root } }, {
          ...options,
          limit: targets.length === 1 ? options.limit : undefined,
          label: this.displayName,
          targetId: this.targetId,
          cwds,
        }),
      ),
    );
    return mergeNativeSessionLists(lists, options.limit);
  }
}

export function createQwenCodeAdapter(): QwenCodeAdapter {
  return new QwenCodeAdapter();
}

export const qwenCodeAdapterPlugin: PluginModule = {
  manifest: {
    manifestVersion: PLUGIN_MANIFEST_VERSION,
    protocolMajor: PLUGIN_PROTOCOL_MAJOR,
    id: "vortex.adapter.qwen-code",
    name: "Qwen Code Adapter",
    version: createRequire(import.meta.url)("../plugin.json").version,
    description: "Harness adapter plugin for Qwen Code CLI via ACP stdio.",
    kind: "harness-adapter",
    capabilities: [
      {
        name: HARNESS_ADAPTER_CAPABILITY,
        version: 1,
        methods: [...adapterMethods, "adapter.tui.prepare", "adapter.tui.cleanup", "adapter.models.list", "adapter.session.fileSize", "adapter.usage.read"],
      },
    ],
  },
  activate(context) {
    return serveHarnessAdapter(createQwenCodeAdapter(), context);
  },
};

export default qwenCodeAdapterPlugin;
