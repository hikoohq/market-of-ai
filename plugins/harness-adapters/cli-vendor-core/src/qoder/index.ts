import { prepareTuiMcpFile } from "@hikoo-ext/cli-tui-core";
import type { HarnessConfigureGatewayOptions, HarnessConfigureGatewayResult } from "@hikoo-core/ai-law-contracts";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  unavailable,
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
  type HarnessSession,
  type HarnessSessionOptions,
  type HarnessTuiPrepareOptions,
} from "@hikoo-core/ai-law-contracts";
import { buildIsolatedEnv, ensureDir, findPathExecutables, runProcess } from "@hikoo-core/ai-tide-core";
import {
  probeCliVersion,
  DEFAULT_ACP_SESSION_OPEN_TIMEOUT_MS, withAcpColdStartRetry,
  acpSessionPermissions, effectiveSessionPermissionMode, configureQoderGateway, type QoderWizardDriver,
  discoverStandardNativeAssets, mountHarnessSkills, commonCliExtraDirs, connectAcpStdio, isConfiguredAcpMcpPermission, listAcpNativeSessions,
  openAcpSession, readAcpHistory,
  prepareStandardCliTuiLaunch,
} from "@hikoo-core/ai-tide-core/adapter";
import { QoderAuthController, queryQoderLoginStatus } from "./auth.js";

const cliHome = homedir();
const profiles = {
  global: {
    targetId: "qoder-cli", displayName: "Qoder CLI", directory: ".qoder", binaries: ["qoder", "qodercli"],
    configEnv: "QODER_CONFIG_DIR", authEnv: "QODER_PERSONAL_ACCESS_TOKEN",
    unsupportedHelp: "Executable is not a supported global Qoder CLI.",
  },
  cn: {
    targetId: "qoder-cn-cli", displayName: "Qoder CLI CN", directory: ".qoder-cn", binaries: ["qoderclicn", "qodercn"],
    configEnv: "QODERCN_CONFIG_DIR", authEnv: "QODERCN_PERSONAL_ACCESS_TOKEN",
    unsupportedHelp: "Executable is not a supported Qoder CLI CN.",
  },
} as const;
type QoderRegion = keyof typeof profiles;

const CLI_VERSION_RANGE = ">=0.1.0";
const ACP_ARGS = ["--acp"];

const CAPABILITIES: HarnessCapabilities = Object.freeze<HarnessCapabilities>({
  permissionModes: ["read-only", "edits", "full-access"],
  openTui: true,
  tuiResume: true,
  releaseTier: "beta",
  nativeCommands: [
    { name: "init", description: "分析项目结构并生成 AGENTS.md 项目记忆文件", dispatch: "prompt", source: "builtin" },
    { name: "memory", description: "查看或刷新项目记忆信息", argHint: "[show|refresh]", dispatch: "prompt", source: "builtin" },
    { name: "about", description: "显示 Qoder CLI 版本与构建信息", dispatch: "prompt", source: "builtin" },
    { name: "help", description: "显示当前 ACP 可用斜杠命令列表", dispatch: "prompt", source: "builtin" },
  ],
  detect: true,
  launch: true,
  workspaceSandboxLaunch: true,
  resume: true,
  interrupt: true,
  history: true,
  mcp: true,
  skills: true,
  skillInjection: "native-directory",
  modelOverride: true,
  reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
  isolatedProfile: true,
  externalKeyConfig: "qoder-pty-wizard",
  identityLogin: true,
  subscriptionOAuth: false,
  steer: false,
  supportedModelProtocols: [],
});

export function parseQoderVersion(output: string): string | null {
  if (/\b(?:codex(?:-cli)?|claude|opencode|codebuddy|trae|kimi|zcode|GitHub Copilot CLI)\b/i.test(output)) return null;
  const match = /\bv?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/.exec(output);
  return match?.[1] ?? null;
}

export function isSupportedQoderVersion(version: string): boolean {
  const [major, minor] = version.split(".").map((part) => Number.parseInt(part, 10));
  return Number.isFinite(major) && Number.isFinite(minor) && (major > 0 || minor >= 1);
}

function qoderEnv(profile: (typeof profiles)[QoderRegion], environment?: HarnessEnvironmentSpec) {
  const configDir = environment?.env?.[profile.configEnv]?.trim() || environment?.configDir || environment?.dataDir ||
    (environment?.homeDir && environment.homeDir !== homedir() ? join(environment.homeDir, profile.directory) : undefined) ||
    process.env[profile.configEnv]?.trim() || join(cliHome, profile.directory);
  return buildIsolatedEnv(process.env, {
    HOME: environment?.homeDir ?? homedir(), ...environment?.env, [profile.configEnv]: resolve(configDir), NO_COLOR: "1",
  });
}

export class QoderAdapter implements HarnessAdapter {
  private readonly profile: (typeof profiles)[QoderRegion];
  private readonly auth: QoderAuthController;

  constructor(private readonly region: QoderRegion, private readonly gatewayDriver?: QoderWizardDriver) {
    this.profile = profiles[region];
    this.auth = new QoderAuthController(this.targetId, this.displayName, this.profile.configEnv,
      () => this.env()[this.profile.configEnv], environment => this.env(environment));
  }

  private env(environment?: HarnessEnvironmentSpec) {
    return qoderEnv(this.profile, environment);
  }

  authStart = (options: Parameters<QoderAuthController["start"]>[0]) => this.auth.start(options);
  authCancel = (options: Parameters<QoderAuthController["cancel"]>[0]) => this.auth.cancel(options);
  authLogout = (options: Parameters<QoderAuthController["logout"]>[0]) => this.auth.logout(options);
  onAuthEvent = (listener: Parameters<QoderAuthController["onEvent"]>[0]) => this.auth.onEvent(listener);

  configureGateway(options: HarnessConfigureGatewayOptions): Promise<HarnessConfigureGatewayResult> {
    return configureQoderGateway(this.region, options, this.env()[this.profile.configEnv], this.gatewayDriver);
  }
  discoverNativeAssets() {
    const nativeDir = this.env()[this.profile.configEnv];
    return discoverStandardNativeAssets({
      skillDirs: [join(nativeDir, "skills"), join(homedir(), ".agents", "skills")],
      mcpFiles: [join(nativeDir, "mcp.json"), join(nativeDir, "settings.json")],
    });
  }
  readonly cliVersionRange = CLI_VERSION_RANGE;
  get targetId() { return this.profile.targetId; }
  get displayName() { return this.profile.displayName; }
  readonly kind = "cli" as const;
  readonly capabilities = CAPABILITIES;
  readonly loginSharing = "relogin" as const;

  async resolveLocation({ harnessDir, identityProfileDir }: HarnessLocationOptions) {
    const configDir = identityProfileDir ?? harnessDir;
    const nativeDir = this.env()[this.profile.configEnv];
    const tempDir = configDir ? join(configDir, "tmp") : undefined;
    return {
      nativeDir,
      environment: {
        homeDir: homedir(),
        configDir: configDir ?? nativeDir,
        ...(configDir ? { dataDir: configDir, tempDir } : {}),
        env: this.env(configDir ? { configDir, tempDir } : undefined),
      },
    };
  }

  async shareLogin(): Promise<void> {}

  async loginStatus({ installation, environment }: { installation?: HarnessInstallation; environment?: HarnessEnvironmentSpec } = {}): Promise<HarnessLoginStatus> {
    if (environment?.env?.[this.profile.authEnv]?.trim()) return { state: "logged-in" };
    if (!installation?.entryPath) return { state: "unknown" };
    const env = this.env(environment);
    return queryQoderLoginStatus(installation.entryPath, env[this.profile.configEnv], env);
  }

  async discover(): Promise<HarnessInstallation[]> {
    const executables = await findPathExecutables([...this.profile.binaries], { extraDirs: commonCliExtraDirs() });
    return Promise.all(executables.map((entryPath) => this.probe(entryPath)));
  }

  async probe(entryPath: string): Promise<HarnessInstallation> {
    const target = resolve(entryPath);
    const base = { targetId: this.targetId, displayName: this.displayName, kind: this.kind, entryPath: target };
    const probe = await probeCliVersion(target, parseQoderVersion);
    const { version } = probe;
    if (!version) return { ...base, ...(probe.available && { configDir: this.env()[this.profile.configEnv] }), ...probe };
    const configDir = this.env()[this.profile.configEnv];
    if (!isSupportedQoderVersion(version)) {
      return { ...base, configDir, version, available: false, reason: "Supported CLI versions: " + this.cliVersionRange };
    }
    const help = await runProcess(target, ["--help"], { timeoutMs: 4_000 });
    const helpText = `${help.stdout}\n${help.stderr}`;
    if (help.timedOut) return { ...base, configDir, version, available: false, reason: "HELP_PROBE_TIMEOUT" };
    const cnHelp = /\bqoderclicn\b|\bQoder CLI CN\b/i.test(helpText);
    const recognized = this.region === "cn" ? cnHelp : !cnHelp && /\bqoder(?:cli)?\b/i.test(helpText);
    if (help.code !== 0 || !recognized) {
      return { ...base, configDir, version, available: false, reason: this.profile.unsupportedHelp };
    }
    return { ...base, configDir, version, available: true };
  }

  async listModels({ entryPath, environment, timeoutMs = 5_000 }: HarnessListModelsOptions): Promise<HarnessListModelsResult> {
    const env = this.env(environment);
    const args = ["--list-models", "--config-dir", env[this.profile.configEnv]];
    const result = await runProcess(resolve(entryPath), args, { cwd: env.HOME, env, timeoutMs });
    if (result.code !== 0 || result.timedOut) throw unavailable("Qoder could not list models.");
    const ids = result.stdout.split(/\r?\n/).flatMap(line => {
      const entry = /^(?:[-*]\s+)?([A-Za-z0-9](?:[\w./:-]*[A-Za-z0-9])?)(?:\s{2,}.+|\s+-\s+.+)?$/.exec(line.trim());
      if (!entry || /^(model|models|name|id)$/i.test(entry[1])) return [];
      return [entry[1]];
    });
    return { models: [...new Set(ids)].map(id => ({ id })), grouping: "none", source: "cli" };
  }

  async prepareLaunch(options: HarnessSessionOptions): Promise<HarnessLaunchPlan> {
    for (const dir of new Set([options.environment?.homeDir, options.environment?.configDir,
      options.environment?.dataDir, options.environment?.tempDir])) {
      if (dir) await ensureDir(dir);
    }
    const env = this.env(options.environment);
    const args = [...ACP_ARGS, "--config-dir", env[this.profile.configEnv]];
    const permission = effectiveSessionPermissionMode(options);
    const mode = { inherit: undefined, "read-only": "plan", edits: "accept_edits", "full-access": "bypass_permissions" }[permission];
    if (mode) args.push("--permission-mode", mode);
    if (options.model) args.push("--model", options.model);
    if (options.reasoningEffort && options.reasoningEffort !== "default") args.push("--reasoning-effort", options.reasoningEffort);
    return { command: resolve(options.entryPath), args, cwd: resolve(options.cwd), env };
  }

  async prepareTuiLaunch(prepareOptions: HarnessTuiPrepareOptions) {
    const { options } = prepareOptions;
    const { env, args: [, ...args] } = await this.prepareLaunch(options);
    if (options.nativeSessionId) args.push("--resume", options.nativeSessionId);
    else if (options.action === "new" && !prepareOptions.connection && options.systemPrompt?.trim())
      args.push("--append-system-prompt", options.systemPrompt.trim());
    for (const dir of options.extraDirs ?? []) args.push("--add-dir", resolve(options.cwd, dir));
    const mcp = await prepareTuiMcpFile(prepareOptions);
    if (mcp) args.push("--mcp-config", mcp.file);
    return prepareStandardCliTuiLaunch({ prepareOptions, env, args, skillMountDir: join(env[this.profile.configEnv], "skills"), cleanups: mcp ? [mcp.cleanup] : [] });
  }

  async openSession(options: HarnessSessionOptions): Promise<HarnessSession> {
    return withAcpColdStartRetry(() => this.openAcpAttempt(options), { resume: options.action === "resume" });
  }

  private async openAcpAttempt(options: HarnessSessionOptions): Promise<HarnessSession> {
    const plan = await this.prepareLaunch(options);
    const cleanup = await mountHarnessSkills(join(plan.env[this.profile.configEnv], "skills"), options.skills);
    const connection = await connectAcpStdio(plan, {
      onStop: cleanup, label: this.displayName, timeoutMs: options.timeoutMs ?? 20_000 })
      .catch(async error => { await cleanup(); throw error; });
    try {
      const configured = new Set((options.mcpServers ?? []).map((server) => server.name).filter(Boolean));
      return await openAcpSession(connection, {
        sessionOpenTimeoutMs: options.timeoutMs ?? DEFAULT_ACP_SESSION_OPEN_TIMEOUT_MS,
        label: this.displayName,
        targetId: this.targetId,
        cwd: plan.cwd,
        resume: options.action === "resume",
        nativeSessionId: options.nativeSessionId,
        rawMcpServers: options.mcpServers,
        mcpEnv: plan.env,
        mcpExtraDirs: commonCliExtraDirs(),
        systemPrompt: options.systemPrompt,
        extraDirs: options.extraDirs,
        model: options.model ? { model: options.model } : undefined,
        reasoningEffort: options.reasoningEffort,
        usingGateway: false,
        ...acpSessionPermissions(options, (params) => isConfiguredAcpMcpPermission(params, configured)),
      }).catch(async error => { await cleanup(); throw error; });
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

export function createQoderVariantAdapter(region: QoderRegion, driver?: QoderWizardDriver): QoderAdapter {
  return new QoderAdapter(region, driver);
}
