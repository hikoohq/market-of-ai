import { prepareTuiLaunch } from "./tui.js";
import { discoverClaudeNativeAssets } from "./native.js";
import { ClaudeAuth } from "./auth.js";
import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpath, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { resolve } from "node:path";
import {
  registerErrorRefs,
  classifyHarnessInstallSource,
  formatHarnessInstallName,
  HARNESS_ADAPTER_CAPABILITY,
  PLUGIN_MANIFEST_VERSION,
  PLUGIN_PROTOCOL_MAJOR,
  invalidArgument,
  nameDiscoveredHarnessInstallations,
  unavailable,
  type HarnessAdapter,
  type HarnessCapabilities,
  type HarnessInstallation,
  type HarnessLaunchPlan,
  type HarnessListModelsOptions,
  type HarnessListModelsResult,
  type HarnessListNativeSessionsOptions,
  type HarnessReadHistoryOptions,
  type HarnessSession,
  type HarnessSessionOptions,
  type PluginModule,
} from "@hikoo-core/ai-law-contracts";
import { LineTransport, ensureDir, isExecutableFile, runProcess, spawnOwned, stopOwned } from "@hikoo-core/ai-tide-core";
import { BaseHarnessAdapter, adapterMethods, serveHarnessAdapter } from "@hikoo-core/ai-tide-core/adapter";
import {
  appendExtraDirArgs,
  buildClaudeEnv,
  claudeLaunchContext,
  prepareSessionArtifacts,
  resolveClaudePermissionModeFlag,
} from "./artifacts.js";
import { CLAUDE_TARGET_ID, claudeLocation, claudeLoginStatus, discoverClaudeExecutables, shareClaudeLogin } from "./location.js";
import { ClaudeStreamSession, watchClaudeProcessErrors } from "./session.js";
import { asRecord, asString, claudeConfigDir, claudeSessionTarget, listClaudeSessions, preserveClaudeHistory, readClaudeHistory, restoreClaudeHistory } from "./transcript.js";
import { readUsage } from "./usage.js";
import { readClaudeOfflineQuota, resolveClaudeModelQuotaBuckets } from "./quota.js";
import { PLUGIN_ERROR_REGISTRY } from "./error-registry.js";

registerErrorRefs(PLUGIN_ERROR_REGISTRY);


export { CLAUDE_TARGET_ID };

export const CLAUDE_DISALLOWED_SCHEDULE_TOOLS = Object.freeze([
  "CronCreate",
  "CronList",
  "CronDelete",
  "ScheduleWakeup",
] as const);

export function mergeDisallowedToolsArgs(args: string[], tools: readonly string[]): void {
  const flag = "--disallowedTools";
  const merged = new Set<string>();
  const first = args.indexOf(flag);
  for (let index = first; index !== -1; index = args.indexOf(flag, index)) {
    let end = index + 1;
    while (end < args.length && !args[end].startsWith("-")) {
      for (const name of args[end].split(",")) {
        const tool = name.trim();
        if (tool) merged.add(tool);
      }
      end++;
    }
    args.splice(index, end - index);
  }
  for (const tool of tools) merged.add(tool);
  if (merged.size > 0)
    args.splice(first === -1 ? args.length : first, 0, flag, [...merged].join(","));
}

const CLAUDE_CAPABILITIES: HarnessCapabilities = Object.freeze<HarnessCapabilities>({
  openTui: true,
  tuiResume: true,
  releaseTier: "ga",
  quotaMode: "offline",
  detect: true,
  launch: true,
  resume: true,
  interrupt: true,
  steer: true,
  history: true,
  nativeCommands: [
    { name: "compact", description: "压缩当前 Claude Code 会话", dispatch: "prompt", source: "builtin" },
    { name: "context", description: "查看当前会话的上下文占用", dispatch: "prompt", source: "builtin" },
    { name: "cost", description: "查看 Claude Code 会话费用与用量", dispatch: "prompt", source: "builtin" },
    { name: "init", description: "初始化项目的 CLAUDE.md 指引", dispatch: "prompt", source: "builtin" },
    { name: "review", description: "审查当前改动或指定的拉取请求", dispatch: "prompt", source: "builtin" },
    { name: "security-review", description: "检查当前分支改动中的安全问题", dispatch: "prompt", source: "builtin" },
  ],
  mcp: true,
  skills: true,
  skillInjection: "native-directory",
  toolFreeSessions: true,
  modelOverride: true,
  contextWindowOverride: true,
  permissionModes: ["read-only", "edits", "full-access"],
  reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
  isolatedProfile: true,
  identityLogin: true,
  subscriptionOAuth: false,
  supportedModelProtocols: ["anthropic-messages"],
});

const installNames = { appBaseName: "Claude", cliName: "Claude Code CLI" };

function parseClaudeVersion(output: string): string | null {
  const match = /\b(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/.exec(output);
  return match?.[1] ?? null;
}

function isSupportedClaudeVersion(version: string): boolean {
  const major = Number.parseInt(version.split(".")[0] ?? "", 10);
  return Number.isFinite(major) && major >= 2;
}

const LIST_MODELS_ARGS = Object.freeze([
  "-p",
  "--input-format",
  "stream-json",
  "--output-format",
  "stream-json",
  "--verbose",
  "--no-session-persistence",
  "--setting-sources",
  "user",
  "--tools",
  "",
  "--strict-mcp-config",
  "--safe-mode",
  "--disable-slash-commands",
  "--no-chrome",
]);

export function parseClaudeModels(raw: unknown): HarnessListModelsResult["models"] {
  if (!Array.isArray(raw)) return [];
  const models: HarnessListModelsResult["models"] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    const row = asRecord(entry);
    const id = asString(row?.value);
    if (!id || id === "default" || seen.has(id)) continue;
    seen.add(id);
    const displayName = asString(row?.displayName);
    const resolved = asString(row?.resolvedModel);
    const label = displayName
      ? resolved && !id.includes(resolved) && !displayName.includes(resolved)
        ? `${displayName} (${resolved})`
        : displayName
      : resolved && resolved !== id
        ? resolved
        : undefined;
    const rawEfforts = row?.supportsEffort === false ? [] : row?.supportedEffortLevels;
    const quotaBuckets = resolveClaudeModelQuotaBuckets(resolved ?? id);
    const efforts = Array.isArray(rawEfforts)
      ? [...new Set(rawEfforts.flatMap((value) => {
          const effort = asString(value);
          return effort ? [effort] : [];
        }))]
      : [];
    models.push({
      id,
      ...(label && label !== id ? { label } : {}),
      reasoningEfforts: efforts,
      ...(quotaBuckets && { quotaBuckets }),
    });
  }
  return models;
}

export class ClaudeCodeAdapter extends BaseHarnessAdapter implements HarnessAdapter {
  protected override resolveCustomModelQuotaBuckets(model: string): readonly string[] | undefined {
    return resolveClaudeModelQuotaBuckets(model);
  }
  readonly cliVersionRange = ">=2.0.0";
  readonly targetId = CLAUDE_TARGET_ID;
  readonly readUsage = readUsage;
  readonly readQuotaOffline = readClaudeOfflineQuota;
  readonly displayName = "Claude Code";
  readonly kind = "cli" as const;
  readonly capabilities = { ...CLAUDE_CAPABILITIES, workspaceSandboxLaunch: true };
  readonly prepareTuiLaunch = prepareTuiLaunch;
  readonly loginSharing = "link" as const;
  resolveLocation = claudeLocation;
  discoverNativeAssets = discoverClaudeNativeAssets;
  shareLogin = shareClaudeLogin;
  loginStatus = claudeLoginStatus;
  private readonly auth = new ClaudeAuth();
  authStart: NonNullable<HarnessAdapter["authStart"]> = (options) => this.auth.login(options);
  authCancel: NonNullable<HarnessAdapter["authCancel"]> = ({ flowId }) => this.auth.cancel(flowId);
  authLogout: NonNullable<HarnessAdapter["authLogout"]> = (options) => this.auth.logout(options);
  onAuthEvent: NonNullable<HarnessAdapter["onAuthEvent"]> = (listener) => this.auth.onEvent(listener);

  async discover(): Promise<HarnessInstallation[]> {
    const executables = await discoverClaudeExecutables();
    return nameDiscoveredHarnessInstallations(await Promise.all(executables.map(entry => this.probe(entry))), installNames);
  }

  async probe(entryPath: string): Promise<HarnessInstallation> {
    const target = resolve(entryPath);
    const resolved = await realpath(target).catch(() => target);
    const base = { targetId: this.targetId, kind: this.kind, entryPath: target, configDir: claudeConfigDir(),
      displayName: formatHarnessInstallName(installNames, classifyHarnessInstallSource(target, resolved)) };
    const unavailable = { ...base, available: false, capabilities: { openTui: false, tuiResume: false, openDesktop: false,
      identityLogin: false, supportedModelProtocols: [] } };
    if (!(await isExecutableFile(target))) {
      return { ...unavailable, version: null, reason: "ENTRY_NOT_EXECUTABLE" };
    }

    const result = await runProcess(target, ["--version"], { timeoutMs: 4_000 });
    const version = result.code === 0 ? parseClaudeVersion(`${result.stdout}\n${result.stderr}`) : null;
    if (!version) {
      return {
        ...unavailable,
        version: null,
        reason: result.timedOut ? "VERSION_PROBE_TIMEOUT" : "VERSION_NOT_RECOGNIZED",
      };
    }

    return isSupportedClaudeVersion(version) ? { ...base, version, available: true }
      : { ...unavailable, version, reason: "Supported CLI versions: " + this.cliVersionRange };
  }

  readHistory(options: HarnessReadHistoryOptions) {
    return readClaudeHistory(claudeConfigDir(options.environment), options.nativeSessionId, options, options.environment?.stateDir);
  }

  listNativeSessions(options: HarnessListNativeSessionsOptions) {
    return listClaudeSessions(options);
  }

  async listModels({ entryPath, environment, timeoutMs = 60_000 }: HarnessListModelsOptions): Promise<HarnessListModelsResult> {
    const cwd = environment?.homeDir ?? homedir();
    const env = buildClaudeEnv({ entryPath, cwd, environment, action: "new" });
    const child = await spawnOwned(resolve(entryPath), [...LIST_MODELS_ARGS], {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    if (!child.stdin || !child.stdout) {
      await stopOwned(child);
      throw unavailable("Failed to open stdio pipes for Claude Code.");
    }
    const transport = new LineTransport({ input: child.stdout, output: child.stdin });
    const requestId = randomUUID();
    let timer: NodeJS.Timeout | undefined;
    try {
      const models = await new Promise<HarnessListModelsResult["models"]>((resolveModels, rejectModels) => {
        let settled = false;
        const finish = (error: Error | null, result?: HarnessListModelsResult["models"]) => {
          if (settled) return;
          settled = true;
          if (error) rejectModels(error);
          else resolveModels(result ?? []);
        };
        timer = setTimeout(() => finish(unavailable("Claude Code model discovery timed out.")), timeoutMs);
        timer.unref();
        watchClaudeProcessErrors(child, error => finish(unavailable(`Claude Code model discovery failed: ${error.message}`)));
        child.stderr?.resume();
        transport.onMessage((raw) => {
          try {
            const msg = asRecord(raw);
            if (msg?.type !== "control_response") return;
            const response = asRecord(msg.response);
            if (asString(response?.request_id) !== requestId) return;
            if (response?.subtype !== "success") {
              finish(unavailable(asString(response?.error) ?? "Claude Code model discovery failed."));
              return;
            }
            finish(null, parseClaudeModels(asRecord(response.response)?.models));
          } catch (error) {
            finish(unavailable(`Claude Code model discovery failed: ${error instanceof Error ? error.message : String(error)}`));
          }
        });
        transport.onClose((error) => {
          finish(unavailable(error?.message ? `Claude Code stream closed: ${error.message}` : "Claude Code exited before returning models."));
        });
        child.once("exit", (code, signal) => {
          finish(unavailable(`Claude Code exited before returning models (code=${String(code)}, signal=${String(signal)}).`));
        });
        try {
          transport.send({ type: "control_request", request_id: requestId, request: { subtype: "initialize" } });
        } catch (error) {
          finish(error instanceof Error ? error : unavailable("Failed to send Claude Code initialize request."));
        }
      });
      return { models, grouping: "none", source: "protocol" };
    } finally {
      clearTimeout(timer);
      try { transport.close(); } catch {}
      await stopOwned(child).catch(() => false);
    }
  }

  private async resolveSessionArgs(
    options: HarnessSessionOptions,
    configDir = claudeConfigDir(options.environment),
  ): Promise<{ nativeSessionId: string; args: string[] }> {
    const savedId = options.action === "resume" ? options.nativeSessionId?.trim() : undefined;
    if (options.action === "resume" && !savedId) {
      throw invalidArgument("Resuming a Claude session requires nativeSessionId.");
    }
    const historyDir = options.environment?.accountDir ? options.environment?.stateDir : undefined;
    const { nativeSessionId, resume } = await claudeSessionTarget(configDir, savedId, historyDir);
    const args = [
      "-p",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--verbose",
      "--replay-user-messages",
      "--include-partial-messages",
      "--setting-sources",
      options.omitTools ? "" : "user,project,local",
    ];
    if (options.omitTools) {
      if (options.mcpServers?.length || options.skills?.length)
        throw invalidArgument("A tool-free Claude session cannot mount MCP servers or skills.");
      args.push("--tools", "", "--strict-mcp-config", "--disallowedTools", "mcp__*",
        "--safe-mode", "--disable-slash-commands", "--no-chrome");
    } else {
      const requestedMode = options.assessmentWorkspace ? undefined : options.permissionMode;
      const permissionMode = requestedMode && requestedMode !== "inherit"
        ? { "read-only": "plan", edits: "acceptEdits", "full-access": "bypassPermissions" }[requestedMode]
        : await resolveClaudePermissionModeFlag(configDir, options.cwd);
      if (permissionMode) args.push("--permission-mode", permissionMode);
      if (options.mcpServers?.length === 0) args.push("--strict-mcp-config");
      mergeDisallowedToolsArgs(args, CLAUDE_DISALLOWED_SCHEDULE_TOOLS);
    }
    args.push(resume ? "--resume" : "--session-id", nativeSessionId);
    const { model } = claudeLaunchContext(options);
    if (model) args.push("--model", model);
    if (options.reasoningEffort) args.push("--effort", options.reasoningEffort);
    if (!options.omitTools) appendExtraDirArgs(args, options.cwd, options.extraDirs);
    return { nativeSessionId, args };
  }

  async prepareLaunch(options: HarnessSessionOptions): Promise<HarnessLaunchPlan> {
    const { args } = await this.resolveSessionArgs(options);
    if (options.modelEndpoint?.baseUrl) {
      // Protect gateway routing in standalone launch plans without placing API keys in process argv.
      args.push(
        "--settings",
        JSON.stringify({ env: { ANTHROPIC_BASE_URL: options.modelEndpoint.baseUrl, ANTHROPIC_AUTH_TOKEN: "" } }),
      );
    }
    return {
      command: resolve(options.entryPath),
      args,
      cwd: resolve(options.cwd),
      env: buildClaudeEnv(options),
    };
  }

  async openSession(options: HarnessSessionOptions): Promise<HarnessSession> {
    const configDir = claudeConfigDir(options.environment);
    const accountDir = options.environment?.accountDir;
    const historyDir = accountDir ? options.environment?.stateDir : undefined;
    const { nativeSessionId, args } = await this.resolveSessionArgs(options, configDir);
    await ensureDir(configDir);
    if (options.environment?.tempDir) await ensureDir(options.environment.tempDir);

    const artifacts = await prepareSessionArtifacts(options);
    if (artifacts.settingsPath) {
      args.push("--settings", artifacts.settingsPath);
    }
    if (artifacts.mcpConfigPath) {
      args.push("--mcp-config", artifacts.mcpConfigPath, "--strict-mcp-config");
      if (artifacts.allowedTools.length > 0) {
        args.push("--allowedTools", artifacts.allowedTools.join(","));
      }
    }
    if (artifacts.systemPromptPath) {
      args.push("--append-system-prompt-file", artifacts.systemPromptPath);
    }
    if (artifacts.pluginDir) {
      args.push("--plugin-dir", artifacts.pluginDir);
    }

    let child: ChildProcess;
    let restored = false;
    try {
      if (options.action === "resume" && historyDir)
        restored = await restoreClaudeHistory(configDir, historyDir, nativeSessionId);
      const command = resolve(options.entryPath);
      const { HIKOO_SANDBOX_EXEC: launcher, HIKOO_SANDBOX_WRITE_BOUNDARY: _writeBoundary, HIKOO_SANDBOX_TMP_ROOT: _tempRoot, ...env } = buildClaudeEnv(options);
      child = await spawnOwned(launcher ?? command, launcher ? [command, ...args] : args, {
        cwd: resolve(options.cwd),
        env,
        stdio: ["pipe", "pipe", "pipe"],
      });
      if (!child.stdin || !child.stdout) {
        await stopOwned(child);
        throw unavailable("Failed to open stdio pipes for Claude Code.");
      }
    } catch (error) {
      if (restored && historyDir) await preserveClaudeHistory(configDir, historyDir, nativeSessionId, true).catch(() => undefined);
      await rm(artifacts.tempDir, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }

    const transport = new LineTransport({ input: child.stdout, output: child.stdin });
    const session = new ClaudeStreamSession({
      child,
      transport,
      nativeSessionId,
      configDir,
      tempDir: artifacts.tempDir,
      historyDir,
      isGateway: Boolean(options.modelEndpoint),
    });
    if (accountDir) await session.waitReady(Math.min(options.timeoutMs ?? 2_000, 2_000));
    const reason = session.terminationReason;
    if (reason !== undefined) {
      await session.close();
      throw unavailable(reason);
    }
    return session;
  }
}

export function createClaudeCodeAdapter(): ClaudeCodeAdapter {
  return new ClaudeCodeAdapter();
}

export const claudeCodeAdapterPlugin: PluginModule = {
  manifest: {
    manifestVersion: PLUGIN_MANIFEST_VERSION,
    protocolMajor: PLUGIN_PROTOCOL_MAJOR,
    id: "vortex.adapter.claude-code",
    name: "Claude Code Adapter",
    version: createRequire(import.meta.url)("../plugin.json").version,
    description: "Harness adapter plugin for Claude Desktop / Claude Code CLI via stream-json.",
    kind: "harness-adapter",
    capabilities: [
      {
        name: HARNESS_ADAPTER_CAPABILITY,
        version: 1,
        methods: [...adapterMethods, "adapter.tui.prepare", "adapter.tui.cleanup", "adapter.models.list", "adapter.usage.read", "adapter.quota.readOffline", "adapter.quota.resolveModelBuckets", "adapter.session.fileSize"],
      },
    ],
  },
  activate(context) {
    return serveHarnessAdapter(createClaudeCodeAdapter(), context);
  },
};

export default claudeCodeAdapterPlugin;
