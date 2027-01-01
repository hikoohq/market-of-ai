import { prepareTuiPromptFile } from "@hikoo-ext/cli-tui-core";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, lstat } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  HARNESS_ADAPTER_CAPABILITY,
  PLUGIN_MANIFEST_VERSION,
  PLUGIN_PROTOCOL_MAJOR,
  failedPrecondition,
  invalidArgument,
  unavailable,
  type HarnessAdapter,
  type HarnessCapabilities,
  type HarnessEnvironmentSpec,
  type HarnessHistoryOptions,
  type HarnessHistoryResult,
  type HarnessInstallation,
  type HarnessLaunchPlan,
  type HarnessListModelsOptions,
  type HarnessListModelsResult,
  type HarnessLocationOptions,
  type HarnessLoginStatus,
  type HarnessMessage,
  type HarnessSendOptions,
  type HarnessSession,
  type HarnessSessionOptions,
  type HarnessTuiPrepareOptions,
  type HarnessSessionStatus,
  type HarnessTurnEvent,
  type HarnessTurnResult,
  type PluginModule,
} from "@hikoo-core/ai-law-contracts";
import { buildIsolatedEnv, ensureDir, findPathExecutables, runProcess } from "@hikoo-core/ai-tide-core";
import {
  probeCliVersion,
  unwrapWorkspaceSandboxPlan,
  adapterMethods,
  commonCliExtraDirs,
  discoverStandardNativeAssets,
  effectiveSessionPermissionMode,
  gatewayBaseUrl,
  pageHistory,
  serveHarnessAdapter,
  prepareStandardCliTuiLaunch,
} from "@hikoo-core/ai-tide-core/adapter";

export const AIDER_TARGET_ID = "aider-cli" as const;

const DISPLAY_NAME = "Aider";
const BINARIES = ["aider"];
const CLI_VERSION_RANGE = ">=0.70.0";
const AIDER_TURN_MODES = new Set(["ask", "code", "architect"]);

const CAPABILITIES: HarnessCapabilities = Object.freeze<HarnessCapabilities>({
  permissionModes: ["read-only", "full-access"],
  openTui: true,
  tuiResume: true,
  releaseTier: "beta",
  detect: true,
  launch: true,
  workspaceSandboxLaunch: true,
  resume: true,
  interrupt: true,
  history: true,
  nativeCommands: [
    { name: "ask", description: "询问代码库问题，不编辑文件", argHint: "问题", dispatch: "prompt", source: "builtin" },
    { name: "code", description: "以代码编辑模式处理单次请求", argHint: "修改要求", dispatch: "prompt", source: "builtin" },
    { name: "architect", description: "以架构模式处理单次请求", argHint: "设计问题", dispatch: "prompt", source: "builtin" },
    { name: "help", description: "查看 Aider 命令或询问用法", dispatch: "prompt", source: "builtin" },
    { name: "ls", description: "列出仓库文件和当前输入中的文件", dispatch: "prompt", source: "builtin" },
    { name: "map", description: "查看当前仓库的代码结构图", dispatch: "prompt", source: "builtin" },
    { name: "tokens", description: "查看当前上下文的 token 占用估算", dispatch: "prompt", source: "builtin" },
  ],
  mcp: false,
  skills: true,
  skillInjection: "prompt",
  modelOverride: true,
  isolatedProfile: true,
  identityLogin: false,
  subscriptionOAuth: false,
  steer: false,
  supportedModelProtocols: ["openai-chat", "anthropic-messages"],
});

export function parseAiderVersion(output: string): string | null {
  if (/\b(?:codex(?:-cli)?|claude|opencode|codebuddy|qwen|trae|kimi|zcode|gemini|copilot)\b/i.test(output)) {
    return null;
  }
  const match = /\bv?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/.exec(output);
  return match?.[1] ?? null;
}

export function isSupportedAiderVersion(version: string): boolean {
  const [major, minor] = version.split(".").map((part) => Number.parseInt(part, 10));
  return Number.isFinite(major) && Number.isFinite(minor) && (major > 0 || minor >= 70);
}

export function isSupportedAiderHelp(helpOutput: string): boolean {
  return /\baider\b/i.test(helpOutput) && /(?:^|\s)--message(?:\s|,|$)/m.test(helpOutput) && /(?:^|\s)--yes-always(?:\s|,|$)/m.test(helpOutput);
}

export function parseAiderModels(output: string): HarnessListModelsResult["models"] {
  const models: HarnessListModelsResult["models"] = [];
  const seen = new Set<string>();
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    const match = /^[-*]\s+([A-Za-z0-9._:/-]+)\s*$/.exec(line);
    if (!match) continue;
    const id = match[1];
    if (seen.has(id)) continue;
    seen.add(id);
    const providerId = /^([^/\s]+)\/\S+$/.exec(id)?.[1];
    models.push({ id, ...(providerId && { providerId }) });
  }
  return models;
}

function nativeAiderDir(): string {
  return join(homedir(), ".aider");
}

function aiderEnv(environment?: HarnessEnvironmentSpec): Record<string, string> {
  const home = resolve(environment?.homeDir ?? environment?.env?.HOME ?? environment?.configDir ?? homedir());
  return buildIsolatedEnv(process.env, {
    ...environment?.env,
    HOME: home,
    TMPDIR: environment?.env?.TMPDIR ?? environment?.tempDir,
  });
}

function aiderSessionsDirectory(home: string, environment?: HarnessEnvironmentSpec): string {
  const dataDir = resolve(environment?.dataDir ?? home);
  return join(dataDir === home ? join(home, ".aider") : dataDir, "hikoo-sessions");
}

function qualifyAiderModel(model: string, protocol: "openai-chat" | "anthropic-messages"): string {
  if (model.includes("/")) return model;
  return protocol === "anthropic-messages" ? `anthropic/${model}` : `openai/${model}`;
}

class AiderHeadlessSession implements HarnessSession {
  readonly id = randomUUID();
  readonly targetId = AIDER_TARGET_ID;
  readonly nativeSessionId: string;
  private readonly listeners = new Set<(event: HarnessTurnEvent) => void>();
  private readonly nativeListeners = new Set<(nativeSessionId: string) => void>();
  private readonly messages: HarnessMessage[] = [];
  private activeChild?: ChildProcessWithoutNullStreams;
  private running = false;
  private closed = false;
  private hasHistory: boolean;
  private pendingSystemPrompt?: string;

  constructor(
    private readonly plan: HarnessLaunchPlan,
    private readonly historyFile: string,
    nativeSessionId: string,
    hasExistingHistory: boolean,
    systemPrompt?: string,
    private readonly readOnly = false,
  ) {
    this.nativeSessionId = nativeSessionId;
    this.hasHistory = hasExistingHistory;
    if (!hasExistingHistory) this.pendingSystemPrompt = systemPrompt?.trim();
    queueMicrotask(() => {
      for (const listener of this.nativeListeners) listener(this.nativeSessionId);
    });
  }

  async status(): Promise<HarnessSessionStatus> {
    return {
      state: this.closed ? "exited" : this.running ? "running" : "idle",
      nativeSessionId: this.nativeSessionId,
    };
  }

  async send(text: string, options: HarnessSendOptions = {}): Promise<HarnessTurnResult> {
    options.signal?.throwIfAborted();
    const trimmed = text.trim();
    if (!trimmed) throw failedPrecondition("Message text must not be empty.");
    if (this.closed) throw unavailable("Aider session is closed.");
    if (this.running) throw failedPrecondition("Aider session already has an active turn.");

    const messageId = options.messageId ?? randomUUID();
    const match = /^\/(\S+)(?:\s+([\s\S]+))?$/.exec(trimmed);
    const name = match?.[1] ?? "", argsText = match?.[2] ?? "";
    if (this.readOnly && name && name !== "ask" &&
        (AIDER_TURN_MODES.has(name) || !CAPABILITIES.nativeCommands?.some(command => command.name === name))) {
      throw failedPrecondition("This Aider command is unavailable in read-only mode.");
    }
    const mode = AIDER_TURN_MODES.has(name);
    if (mode && !argsText) throw invalidArgument(`Aider /${name} requires a request for this turn.`);
    const local = CAPABILITIES.nativeCommands?.some(command => command.name === name) && !mode && !(name === "help" && argsText);
    const instructions = this.pendingSystemPrompt;
    let promptText = trimmed;
    if (instructions && !local) {
      // Aider's one-shot command parser requires the slash token to stay first.
      promptText = mode || name === "help" ? `/${name} ${instructions}\n\n${argsText}` : `${instructions}\n\n${trimmed}`;
    }

    const args = [
      ...this.plan.args,
      "--chat-history-file",
      this.historyFile,
      ...(this.hasHistory ? ["--restore-chat-history"] : []),
      "--message",
      promptText,
    ];

    this.running = true;
    this.emit({ type: "turn-started", messageId });
    this.messages.push({
      id: `${messageId}:user`,
      role: "user",
      createdAt: new Date().toISOString(),
      parts: [{ type: "text", text: trimmed }],
    });

    let stdout = "";
    let stderr = "";
    try {
      const code = await new Promise<number | null>((resolveExit, rejectExit) => {
        const child = spawn(this.plan.command, args, {
          cwd: this.plan.cwd,
          env: this.plan.env,
          stdio: ["pipe", "pipe", "pipe"],
        });
        this.activeChild = child;
        child.stdin.end();
        child.stdout.on("data", (chunk: Buffer) => {
          const delta = chunk.toString("utf8");
          stdout += delta;
          if (delta) this.emit({ type: "text-delta", messageId, delta });
        });
        child.stderr.on("data", (chunk: Buffer) => {
          stderr = (stderr + chunk.toString("utf8")).slice(-8192);
        });
        const onAbort = () => child.kill("SIGTERM");
        options.signal?.addEventListener("abort", onAbort, { once: true });
        child.on("error", (err) => {
          options.signal?.removeEventListener("abort", onAbort);
          rejectExit(err);
        });
        child.on("close", (exitCode) => {
          options.signal?.removeEventListener("abort", onAbort);
          resolveExit(exitCode);
        });
      });

      const finalText = stdout.trim();
      if (code !== 0) {
        const err = stderr.trim() || `Aider exited with code ${code ?? "signal"}.`;
        this.emit({ type: "turn-failed", messageId, error: err });
        return {
          messageId,
          nativeSessionId: this.nativeSessionId,
          accepted: true,
          complete: false,
          error: err,
        };
      }
      if (!local) {
        this.hasHistory = true;
        this.pendingSystemPrompt = undefined;
      }
      const assistantMessage: HarnessMessage = {
        id: `${messageId}:assistant`,
        role: "assistant",
        createdAt: new Date().toISOString(),
        parts: [{ type: "text", text: finalText }],
      };
      this.messages.push(assistantMessage);
      const result: HarnessTurnResult = {
        messageId,
        nativeSessionId: this.nativeSessionId,
        accepted: true,
        complete: true,
        text: finalText,
        messages: [assistantMessage],
      };
      this.emit({ type: "turn-completed", result });
      return result;
    } finally {
      this.activeChild = undefined;
      this.running = false;
    }
  }

  async interrupt(): Promise<void> {
    this.activeChild?.kill("SIGTERM");
  }

  async fileSize(): Promise<number | null> {
    if (this.closed) return null;
    const info = await lstat(this.historyFile).catch(() => undefined);
    return !this.closed && info?.isFile() ? info.size : null;
  }

  async history(options: HarnessHistoryOptions = {}): Promise<HarnessHistoryResult> {
    return pageHistory(this.messages, options);
  }

  onEvent(listener: (event: HarnessTurnEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onNativeSession(listener: (nativeSessionId: string) => void): () => void {
    this.nativeListeners.add(listener);
    listener(this.nativeSessionId);
    return () => this.nativeListeners.delete(listener);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.activeChild?.kill("SIGTERM");
    this.activeChild = undefined;
    this.emit({ type: "session-closed" });
    this.listeners.clear();
    this.nativeListeners.clear();
  }

  private emit(event: HarnessTurnEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Isolate listener failures.
      }
    }
  }
}

export class AiderAdapter implements HarnessAdapter {
  readonly cliVersionRange = CLI_VERSION_RANGE;
  readonly targetId = AIDER_TARGET_ID;
  readonly displayName = DISPLAY_NAME;
  readonly kind = "cli" as const;
  readonly capabilities = CAPABILITIES;
  readonly loginSharing = "relogin" as const;

  discoverNativeAssets() {
    return discoverStandardNativeAssets({
      skillDirs: [join(homedir(), ".agents", "skills")],
    });
  }

  async resolveLocation({ harnessDir, identityProfileDir, isolatedConfig }: HarnessLocationOptions) {
    const profile = identityProfileDir ?? (isolatedConfig ? harnessDir : undefined);
    const isolated = profile !== undefined;
    const homeDir = resolve(profile ?? homedir());
    const sessionRoot = resolve(identityProfileDir ?? harnessDir ?? homedir());
    const tempDir = isolated ? join(homeDir, "tmp") : undefined;
    return {
      nativeDir: nativeAiderDir(),
      environment: {
        homeDir,
        configDir: isolated ? homeDir : nativeAiderDir(),
        dataDir: isolated ? homeDir : join(sessionRoot, ".aider"),
        ...(tempDir ? { tempDir } : {}),
        env: { HOME: homeDir, ...(tempDir ? { TMPDIR: tempDir } : {}) },
      },
    };
  }

  async shareLogin(): Promise<void> {}

  async loginStatus({ environment }: { installation?: HarnessInstallation; environment?: HarnessEnvironmentSpec } = {}): Promise<HarnessLoginStatus> {
    if (
      environment?.env?.OPENAI_API_KEY?.trim() ||
      environment?.env?.ANTHROPIC_API_KEY?.trim() ||
      environment?.env?.GEMINI_API_KEY?.trim() ||
      environment?.env?.DEEPSEEK_API_KEY?.trim()
    ) {
      return { state: "logged-in" };
    }
    const home = environment?.homeDir ?? environment?.env?.HOME ?? homedir();
    const envFile = await readFile(join(resolve(home), ".env"), "utf8").catch(() => "");
    if (/^\s*(?:OPENAI|ANTHROPIC|GEMINI|DEEPSEEK)_API_KEY\s*=\s*\S+/m.test(envFile)) {
      return { state: "logged-in" };
    }
    return { state: "unknown" };
  }

  async discover(): Promise<HarnessInstallation[]> {
    const executables = await findPathExecutables(BINARIES, { extraDirs: commonCliExtraDirs() });
    return Promise.all(executables.map((entryPath) => this.probe(entryPath)));
  }

  async probe(entryPath: string): Promise<HarnessInstallation> {
    const target = resolve(entryPath);
    const base = { targetId: this.targetId, displayName: this.displayName, kind: this.kind, entryPath: target };
    const probe = await probeCliVersion(target, parseAiderVersion);
    const { version } = probe;
    if (!version) return { ...base, ...(probe.available && { configDir: nativeAiderDir() }), ...probe };
    if (!isSupportedAiderVersion(version)) {
      return {
        ...base,
        configDir: nativeAiderDir(),
        version,
        available: false,
        reason: "Supported CLI versions: " + this.cliVersionRange,
      };
    }
    const help = await runProcess(target, ["--help"], { timeoutMs: 5_000 });
    const helpText = `${help.stdout}\n${help.stderr}`;
    if (help.timedOut) {
      return { ...base, configDir: nativeAiderDir(), version, available: false, reason: "HELP_PROBE_TIMEOUT" };
    }
    if (help.code !== 0 || !isSupportedAiderHelp(helpText)) {
      return {
        ...base,
        configDir: nativeAiderDir(),
        version,
        available: false,
        reason: "Executable is not a supported Aider CLI.",
      };
    }
    return { ...base, configDir: nativeAiderDir(), version, available: true };
  }

  async listModels({ entryPath, environment, timeoutMs = 5_000 }: HarnessListModelsOptions): Promise<HarnessListModelsResult> {
    const env = aiderEnv(environment);
    const result = await runProcess(resolve(entryPath), ["--list-models", ""], { cwd: env.HOME, env, timeoutMs });
    if (result.code !== 0 || result.timedOut) throw unavailable("Aider could not list models.");
    return { models: parseAiderModels(result.stdout), grouping: "provider", source: "cli" };
  }

  async prepareLaunch(options: HarnessSessionOptions): Promise<HarnessLaunchPlan> {
    for (const dir of new Set([
      options.environment?.homeDir,
      options.environment?.configDir,
      options.environment?.dataDir,
      options.environment?.tempDir,
    ])) {
      if (dir) await ensureDir(dir);
    }
    const env = aiderEnv(options.environment);
    const args = ["--no-pretty", "--no-auto-commits", "--no-check-update"];
    const permission = effectiveSessionPermissionMode(options);
    if (permission === "read-only") args.push("--chat-mode", "ask");
    if (permission === "full-access") args.push("--yes-always");
    const model =
      options.model?.trim() ||
      options.modelEndpoint?.defaultModelId?.trim() ||
      options.modelEndpoint?.models?.[0]?.id?.trim();
    const endpoint = options.modelEndpoint;

    if (endpoint) {
      const protocol = endpoint.protocol === "anthropic-messages" ? "anthropic-messages" : "openai-chat";
      if (protocol === "anthropic-messages") {
        env.ANTHROPIC_API_KEY = endpoint.apiKey;
        const anthropicRoot = gatewayBaseUrl(endpoint.baseUrl, false);
        env.ANTHROPIC_API_BASE = anthropicRoot;
        env.ANTHROPIC_BASE_URL = anthropicRoot;
      } else {
        env.OPENAI_API_KEY = endpoint.apiKey;
        env.OPENAI_API_BASE = gatewayBaseUrl(endpoint.baseUrl, true);
      }
      if (model) {
        args.push("--model", qualifyAiderModel(model, protocol));
      }
    } else if (model) {
      args.push("--model", model);
    }

    for (const skill of options.skills ?? []) {
      const file = resolve(skill.entryFile || join(skill.dirPath, "SKILL.md"));
      args.push("--read", file);
    }
    return { command: resolve(options.entryPath), args, cwd: resolve(options.cwd), env };
  }

  async prepareTuiLaunch(prepareOptions: HarnessTuiPrepareOptions) {
    const { options } = prepareOptions;
    const { env, args: launchArgs } = await this.prepareLaunch(options);
    const args = launchArgs.filter(arg => arg !== "--no-pretty");
    const sessionsDir = aiderSessionsDirectory(env.HOME, options.environment);
    const nativeSessionId = options.nativeSessionId?.trim().replace(/[^A-Za-z0-9._-]/g, "_") ?? `aider-${randomUUID()}`;
    args.push("--chat-history-file", join(sessionsDir, nativeSessionId + ".md"));
    if (options.nativeSessionId) args.push("--restore-chat-history");
    const prompt = await prepareTuiPromptFile(prepareOptions);
    if (prompt) args.push("--read", prompt.file);
    return prepareStandardCliTuiLaunch({ prepareOptions, env, args, nativeSessionId, ensureDirs: [sessionsDir],
      cleanups: prompt ? [prompt.cleanup] : [] });
  }

  async openSession(options: HarnessSessionOptions): Promise<HarnessSession> {
    const plan = unwrapWorkspaceSandboxPlan(await this.prepareLaunch(options));
    const sessionsDir = aiderSessionsDirectory(plan.env.HOME, options.environment);
    await ensureDir(sessionsDir);
    const isResume = options.action === "resume" && Boolean(options.nativeSessionId?.trim());
    const nativeSessionId = isResume
      ? options.nativeSessionId!.trim().replace(/[^A-Za-z0-9._-]/g, "_")
      : `aider-${randomUUID()}`;
    const historyFile = join(sessionsDir, `${nativeSessionId}.md`);
    return new AiderHeadlessSession(plan, historyFile, nativeSessionId, isResume, options.systemPrompt,
      effectiveSessionPermissionMode(options) === "read-only");
  }
}

export function createAiderAdapter(): AiderAdapter {
  return new AiderAdapter();
}

export const aiderAdapterPlugin: PluginModule = {
  manifest: {
    manifestVersion: PLUGIN_MANIFEST_VERSION,
    protocolMajor: PLUGIN_PROTOCOL_MAJOR,
    id: "vortex.adapter.aider",
    name: "Aider Adapter",
    version: createRequire(import.meta.url)("../plugin.json").version,
    description: "Harness adapter plugin for Aider open-source CLI (aider) with OpenAI/Anthropic gateway and chat-history session support.",
    kind: "harness-adapter",
    capabilities: [{ name: HARNESS_ADAPTER_CAPABILITY, version: 1, methods: [...adapterMethods, "adapter.tui.prepare", "adapter.tui.cleanup", "adapter.models.list", "adapter.session.fileSize"] }],
  },
  activate(context) {
    return serveHarnessAdapter(createAiderAdapter(), context);
  },
};

export default aiderAdapterPlugin;
