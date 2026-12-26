import { composeTuiCleanups, probeCliVersion } from "@hikoo-core/ai-tide-core/adapter";
import { prepareTuiLaunch } from "./tui.js";
import { codexConfigDir, discoverCodexNativeAssets, positiveSafeInt, readCodexConfigContextWindow,
  readCodexModelsCacheContextWindows } from "./native.js";
import { CodexAuth } from "./auth.js";
import { checkNativeSessionId, BaseHarnessAdapter, serveHarnessAdapter } from "@hikoo-core/ai-tide-core/adapter";
import { codexHistoryHome, listCodexRollouts, readCodexRollout } from "./history.js";
import {
  CODEX_APP_ENTRY_RELS,
  CODEX_TARGET_ID,
  FILE_AUTH,
  codexLocation,
  codexLoginStatus,
  discoverCodexExecutables,
  resolveCodexEntryPath,
  shareCodexLogin,
} from "./location.js";
import { CodexMcpHost, CodexStdioMcpProxy, HOST_MCP_SERVER_NAMES, isCodexHostMcpName } from "./mcp-router.js";
import { createRequire } from "node:module";
import { realpath, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import {
  registerErrorRefs,
  classifyHarnessInstallSource,
  failedPrecondition,
  formatHarnessInstallName,
  harnessAppBundlePath,
  invalidArgument,
  nameDiscoveredHarnessInstallations,
  notSupported,
  unavailable,
  type HarnessAdapter,
  type HarnessArchiveSessionOptions,
  type HarnessArchiveSessionResult,
  type HarnessCapabilities,
  type HarnessInstallation,
  type HarnessLaunchPlan,
  type HarnessListModelsOptions,
  type HarnessListModelsResult,
  type HarnessMcpServer,
  type HarnessModelCatalogEntry,
  type HarnessListNativeSessionsOptions,
  type HarnessReadHistoryOptions,
  type HarnessOpenDesktopOptions,
  type HarnessOpenDesktopResult,
  type HarnessRecoverOptions,
  type HarnessRecoverResult,
  type HarnessSession,
  type HarnessSessionOptions,
  type HarnessSubscriptionProfile,
  type PluginModule,
} from "@hikoo-core/ai-law-contracts";
import {
  buildIsolatedEnv,
  ensureDir,
  isExecutableFile,
  quitMacApp,
  runProcess,
  stopOwned,
} from "@hikoo-core/ai-tide-core";
import { appendCodexContextWindowArgs, buildCodexEnv, buildCodexMcp, codexContextWindowConfig, codexMcpOverride,
  hasOuterWriteBoundary, mountAssessmentSkills } from "./launch.js";
import { mountCodexSkills, syncCodexSkills } from "./skills-mount.js";
import { asRecord, asString, isActiveWriterError, spawnCodexAppServer, type AppServerConn } from "./app-server.js";
import { CodexAppServerSession } from "./session.js";
import { discoverCodexCommandSkills, fingerprintCodexSkillInputs } from "./native-commands.js";
import { readUsage } from "./usage.js";
import { readCodexOfflineQuota, resolveCodexModelQuotaBuckets } from "./quota.js";
import { readCodexAccountFingerprint } from "./auth-fingerprint.js";
import { PLUGIN_ERROR_REGISTRY } from "./error-registry.js";

registerErrorRefs(PLUGIN_ERROR_REGISTRY);


export { CODEX_TARGET_ID };

const CODEX_BUNDLE_ID = "com.openai.codex";
const CODEX_CAPABILITIES: HarnessCapabilities = Object.freeze<HarnessCapabilities>({
  openTui: true,
  tuiResume: true,
  releaseTier: "ga",
  quotaMode: "offline",
  nativeCommands: [
    { name: "compact", description: "压缩当前 Codex 会话", dispatch: "rpc", source: "builtin" },
    { name: "review", description: "审阅当前工作区改动", argHint: "[审阅要求]", dispatch: "rpc", source: "builtin" },
  ],
  detect: true,
  launch: true,
  resume: true,
  interrupt: true,
  history: true,
  archiveSession: true,
  mcp: true,
  skills: true,
  skillInjection: "native-directory",
  modelOverride: true,
  contextWindowOverride: true,
  reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
  permissionModes: ["read-only", "edits", "full-access"],
  isolatedProfile: true,
  identityLogin: true,
  authMethods: Object.freeze(["browser", "device-code"] as const),
  subscriptionOAuth: true,
  steer: true,
  openDesktop: process.platform === "darwin",
  openDesktopPlatforms: ["darwin"],
  openDesktopDirectory: true,
  appBundleEntries: CODEX_APP_ENTRY_RELS,
  recoveryActions: Object.freeze(process.platform === "darwin" ? ["reload-mcp", "reopen-desktop"] as const : ["reload-mcp"] as const),
  supportedModelProtocols: ["openai-responses"],
  assessmentWorkspace: true,
});

const CODEX_SUBSCRIPTION_PROFILE: HarnessSubscriptionProfile = Object.freeze<HarnessSubscriptionProfile>({
  issuer: "https://auth.openai.com",
  baseUrl: "https://api.openai.com/v1",
  protocols: Object.freeze(["openai-responses"] as const),
  scopes: Object.freeze([
    "openid",
    "profile",
    "email",
    "offline_access",
    "resource.invoke",
    "chatgpt.tokens.use.direct",
  ] as const),
  requiredScopes: Object.freeze(["chatgpt.tokens.use.direct"] as const),
  resource: "https://api.openai.com/v1",
  dynamicClientId: "dynamic_agent_client",
  clientName: "Hikoo",
  supportsQuota: false,
});

const installNames = { appBaseName: "Codex", cliName: "Codex CLI" };

async function findCodexDesktopApp(home: string, entryPath: string): Promise<string | undefined> {
  const selected = harnessAppBundlePath(resolve(entryPath));
  const paths = selected ? [selected] : ["/Applications", join(home, "Applications")]
    .flatMap((dir) => [join(dir, "Codex.app"), join(dir, "ChatGPT.app")]);
  for (const appPath of new Set(paths)) {
    if (!(await stat(appPath).catch(() => undefined))?.isDirectory()) continue;
    const plistPath = join(appPath, "Contents", "Info.plist");
    const id = await runProcess("/usr/bin/plutil", ["-extract", "CFBundleIdentifier", "raw", plistPath], { timeoutMs: 3_000 });
    if (id.code !== 0 || id.stdout.trim() !== CODEX_BUNDLE_ID) continue;
    const executable = await runProcess("/usr/bin/plutil", ["-extract", "CFBundleExecutable", "raw", plistPath], { timeoutMs: 3_000 });
    const name = executable.stdout.trim();
    if (executable.code === 0 && name && basename(name) === name && await isExecutableFile(join(appPath, "Contents", "MacOS", name)))
      return appPath;
  }
}

function isSupportedCodexVersion(version: string): boolean {
  const [major, minor] = version.split(".").map((n) => Number.parseInt(n, 10));
  return Number.isFinite(major) && Number.isFinite(minor) && (major > 0 || minor >= 171);
}

function parseCodexVersion(output: string): string | null {
  const match = /\bcodex(?:-cli)?\s+v?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/i.exec(output)
    ?? /\bv?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/.exec(output);
  return match?.[1] ?? null;
}

export interface CodexAdapterOptions {
  pollIntervalMs?: number;
  idleTimeoutMs?: number;
  runtimeDir?: string;
  quitDesktopApp?: () => Promise<boolean>;
  hasDesktopApp?: (home: string) => Promise<boolean>;
  runDesktopProcess?: typeof runProcess;
}

export class CodexAdapter extends BaseHarnessAdapter implements HarnessAdapter {
  protected override resolveCustomModelQuotaBuckets(model: string): readonly string[] | undefined {
    return resolveCodexModelQuotaBuckets(model);
  }
  readonly cliVersionRange = ">=0.171.0";
  readonly targetId = CODEX_TARGET_ID;
  readonly readUsage = readUsage;
  readonly readQuotaOffline = readCodexOfflineQuota;
  readonly readAccountFingerprint = readCodexAccountFingerprint;
  readonly displayName = "Codex";
  readonly kind = "cli" as const;
  readonly capabilities = { ...CODEX_CAPABILITIES, workspaceSandboxLaunch: true };
  readonly prepareTuiLaunch = prepareTuiLaunch;
  readonly subscriptionProfile = CODEX_SUBSCRIPTION_PROFILE;
  readonly loginSharing = "link" as const;
  resolveLocation = codexLocation;
  discoverNativeAssets = discoverCodexNativeAssets;
  shareLogin = shareCodexLogin;
  loginStatus = codexLoginStatus;
  private readonly auth = new CodexAuth();
  authStart: NonNullable<HarnessAdapter["authStart"]> = (options) => this.auth.login(options);
  authCancel: NonNullable<HarnessAdapter["authCancel"]> = ({ flowId }) => this.auth.cancel(flowId);
  authLogout: NonNullable<HarnessAdapter["authLogout"]> = (options) => this.auth.logout(options);
  onAuthEvent: NonNullable<HarnessAdapter["onAuthEvent"]> = (listener) => this.auth.onEvent(listener);

  readonly mcpHost?: CodexMcpHost;
  private readonly pollIntervalMs: number;

  constructor(private readonly options: CodexAdapterOptions = {}) {
    super();
    this.pollIntervalMs = options.pollIntervalMs ?? 500;
    this.mcpHost = options.runtimeDir ? new CodexMcpHost(options.runtimeDir) : undefined;
  }

  async dispose(): Promise<void> {
    await this.auth.dispose();
    await this.mcpHost?.close();
  }

  async discover(): Promise<HarnessInstallation[]> {
    const executables = await discoverCodexExecutables();
    return nameDiscoveredHarnessInstallations(await Promise.all(executables.map(entry => this.probe(entry))), installNames);
  }

  async probe(entryPath: string): Promise<HarnessInstallation> {
    const target = resolveCodexEntryPath(entryPath);
    const resolved = await realpath(target).catch(() => target);
    const unavailableCapabilities = { openTui: false, tuiResume: false, openDesktop: false, openDesktopDirectory: false,
      identityLogin: false, supportedModelProtocols: [] };
    const base = { targetId: this.targetId, kind: this.kind, entryPath: target, configDir: codexConfigDir(),
      displayName: formatHarnessInstallName(installNames, classifyHarnessInstallSource(target, resolved)) };
    const probe = await probeCliVersion(target, parseCodexVersion);
    const { version } = probe;
    if (!probe.available) return { ...base, ...probe, capabilities: unavailableCapabilities };

    if (version && !isSupportedCodexVersion(version)) {
      return { ...base, version, available: false, capabilities: unavailableCapabilities,
        reason: "Supported CLI versions: " + this.cliVersionRange };
    }
    const desktopEntry = harnessAppBundlePath(target) ? target : resolved;
    const openDesktop = this.capabilities.openDesktop === true && Boolean(await this.detectDesktopApp(homedir(), desktopEntry));
    return {
      ...base,
      ...probe,
      capabilities: { openTui: true, tuiResume: true, openDesktop, openDesktopDirectory: openDesktop },
    };
  }

  readHistory(options: HarnessReadHistoryOptions) {
    return readCodexRollout(codexHistoryHome(options.environment), options.nativeSessionId, options);
  }

  async archiveSession({ entryPath, nativeSessionId, cwd, environment }: HarnessArchiveSessionOptions): Promise<HarnessArchiveSessionResult> {
    const threadId = checkNativeSessionId(nativeSessionId);
    const launch = await this.prepareLaunch({
      entryPath, environment, action: "new",
      cwd: cwd && (await stat(cwd).catch(() => undefined))?.isDirectory() ? cwd : environment?.env?.HOME ?? homedir(),
    });
    const { child, peer } = await spawnCodexAppServer({ launch, configuredMcpServers: new Set(), timeoutMs: 5_000 });
    try {
      await peer.call("thread/archive", { threadId });
      return { archived: true };
    } finally {
      peer.close();
      await stopOwned(child);
    }
  }

  async listNativeSessions(options: HarnessListNativeSessionsOptions) {
    const rows = await listCodexRollouts(options);
    return rows.map((row) => ({ ...row, targetId: this.targetId }));
  }

  async openDesktop(options: HarnessOpenDesktopOptions): Promise<HarnessOpenDesktopResult> {
    if (!this.capabilities.openDesktop) throw notSupported("Opening Codex Desktop requires macOS.");
    const { cwd, installation, environment } = options;
    const home = environment?.env?.HOME ?? homedir();
    const app = await this.requireDesktopApp(home, installation.entryPath);
    const env = buildIsolatedEnv(process.env, {
      HOME: home,
      CODEX_HOME: environment?.configDir ?? environment?.env?.CODEX_HOME,
    });
    const run = this.options.runDesktopProcess ?? runProcess;
    const result = options.openDirectory === false
      ? await run("/usr/bin/open", app ? ["-a", app] : ["-b", CODEX_BUNDLE_ID], { env })
      : await run(resolveCodexEntryPath(installation.entryPath), ["app", cwd], { cwd, env });
    if (result.code !== 0 || result.error || result.timedOut) throw failedPrecondition("Could not open Codex Desktop.");
    return { opened: true };
  }

  private async detectDesktopApp(home: string, entryPath: string): Promise<string | true | undefined> {
    if (this.options.hasDesktopApp) {
      return (await this.options.hasDesktopApp(home)) ? true : undefined;
    }
    return findCodexDesktopApp(home, entryPath);
  }

  private async requireDesktopApp(home: string, entryPath: string) {
    const path = harnessAppBundlePath(entryPath) ? entryPath : await realpath(entryPath).catch(() => entryPath);
    const app = await this.detectDesktopApp(home, path);
    if (app) return app === true ? undefined : app;
    throw failedPrecondition("Codex Desktop app is not installed.", { code: "DESKTOP_APP_NOT_INSTALLED" });
  }

  async recover({ action, installation, cwd, environment }: HarnessRecoverOptions): Promise<HarnessRecoverResult> {
    if (!this.capabilities.recoveryActions?.includes(action)) throw notSupported("Host recovery unavailable.");
    const home = environment?.env?.HOME ?? homedir(), { mcpHost } = this;
    if (action === "reopen-desktop") {
      await this.requireDesktopApp(home, installation.entryPath);
      if (!await (this.options.quitDesktopApp ?? (() => quitMacApp(CODEX_BUNDLE_ID)))())
        throw failedPrecondition("Codex Desktop did not quit.", { code: "DESKTOP_QUIT_TIMEOUT" });
    } else if (!mcpHost) {
      throw unavailable("Codex host MCP is unavailable.");
    }
    if (mcpHost) {
      const effectiveHome = resolve(environment?.configDir ?? environment?.homeDir ?? join(home, ".codex"));
      await mcpHost.start();
      for (const name of HOST_MCP_SERVER_NAMES) await mcpHost.ensureCodexConfig(effectiveHome, name);
    }
    if (action === "reopen-desktop") await this.openDesktop({ installation, cwd, environment });
    else await mcpHost?.refreshMcpTools();
    return { recovered: true, action };
  }

  async prepareLaunch(options: HarnessSessionOptions, mcp = buildCodexMcp(options.mcpServers)): Promise<HarnessLaunchPlan> {
    const args = ["app-server"];
    appendCodexContextWindowArgs(args, options.contextWindowTokens);
    if (options.reasoningEffort) args.push("-c", "model_reasoning_effort=" + JSON.stringify(options.reasoningEffort));
    // Codex cannot apply its own Seatbelt inside the workspace Seatbelt launcher.
    if (hasOuterWriteBoundary(options.environment?.env) && !options.assessmentWorkspace && !options.omitTools)
      args.push("-c", 'sandbox_mode="danger-full-access"');
    if (options.assessmentWorkspace || options.omitTools) {
      const skillPaths = (options.skills ?? []).map(skill => JSON.stringify(resolve(skill.dirPath)) + '="read"');
      const paths = ['":minimal"="read"', ...(options.omitTools ? [] : [
        JSON.stringify(await realpath(options.cwd)) + '="write"', ...new Set(skillPaths),
      ])];
      args.push(
        "-c", 'default_permissions="hikoo-assessment"',
        "-c", "permissions.hikoo-assessment={filesystem={" + paths.join(",") + "},network={enabled=false}}",
        "-c", 'shell_environment_policy.inherit="none"',
        "-c", 'shell_environment_policy.include_only=["PATH","LANG","LC_*"]',
        "-c", 'web_search="disabled"',
        "-c", "features.apps=false",
        "-c", "features.multi_agent=false",
        "-c", "features.multi_agent_v2=false",
        "-c", "agents.enabled=false",
        "-c", "features.code_mode_host=" + Boolean(mcp && !options.omitTools),
        "-c", "features.hooks=false",
        "-c", "features.plugins=false",
        "-c", codexMcpOverride(mcp),
      );
      if (options.omitTools) args.push(
        "-c", "features.shell_tool=false", "-c", "features.unified_exec=false",
      );
    }
    if (options.environment?.tempDir) await ensureDir(options.environment.tempDir);
    const explicitHome = options.environment?.configDir ?? options.environment?.homeDir;
    const effectiveHome = resolve(codexHistoryHome(options.environment));
    if (explicitHome) {
      await ensureDir(effectiveHome);
      if (!options.assessmentWorkspace && !options.omitTools) await syncCodexSkills(effectiveHome, options.skills);
      args.push("-c", FILE_AUTH, "-c", `sqlite_home=${JSON.stringify(resolve(options.environment?.dataDir ?? effectiveHome))}`);
      args.push("-c", `log_dir=${JSON.stringify(join(effectiveHome, "log"))}`);
    } else if (!options.assessmentWorkspace && !options.omitTools && options.skills?.length) {
      await syncCodexSkills(effectiveHome, options.skills, false);
    }
    if (options.modelEndpoint) {
      args.push(
        "-c", `model_provider="hikoo_gateway"`,
        "-c", `model_providers.hikoo_gateway.name="HikooGateway"`,
        "-c", `model_providers.hikoo_gateway.base_url=${JSON.stringify(options.modelEndpoint.baseUrl)}`,
        "-c", `model_providers.hikoo_gateway.wire_api="responses"`,
        "-c", `model_providers.hikoo_gateway.env_key="HIKOO_GATEWAY_API_KEY"`,
      );
    }
    return {
      command: resolveCodexEntryPath(options.entryPath),
      args,
      cwd: resolve(options.cwd),
      env: buildCodexEnv(options, mcp?.env),
    };
  }

  async listModels({ entryPath, environment, timeoutMs = 60_000 }: HarnessListModelsOptions): Promise<HarnessListModelsResult> {
    const cwd = environment?.homeDir ?? homedir();
    const options: HarnessSessionOptions = { entryPath, cwd, environment, action: "new" };
    const explicitHome = asString(environment?.configDir) ?? asString(environment?.homeDir) ?? asString(environment?.env?.CODEX_HOME);
    const envHome = asString(environment?.env?.HOME);
    const nativeDir = resolve(codexConfigDir());
    const codexHome = resolve(explicitHome ?? (envHome ? join(envHome, ".codex") : nativeDir));
    const configWindow = await readCodexConfigContextWindow(codexHome);
    const env = { ...buildCodexEnv(options), CODEX_HOME: codexHome };
    const args = ["app-server"];
    if (environment?.configDir || environment?.homeDir) args.push("-c", FILE_AUTH);
    const deadline = Date.now() + timeoutMs;
    const { child, peer } = await spawnCodexAppServer({
      launch: { command: resolveCodexEntryPath(entryPath), args, cwd, env },
      configuredMcpServers: new Set(), timeoutMs,
    });
    const models: HarnessModelCatalogEntry[] = [];
    try {
      const cursors = new Set<string>();
      let cursor: string | undefined;
      do {
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw unavailable("Codex model discovery timed out.");
        const page = await peer.call<{ data: unknown[]; nextCursor?: string | null }>("model/list",
          { includeHidden: false, ...(cursor && { cursor }) }, remaining);
        for (const raw of page.data) {
          const row = asRecord(raw), id = asString(row?.model) ?? asString(row?.id), label = asString(row?.displayName);
          if (!id || row?.hidden === true) continue;
          const efforts = row?.supportedReasoningEfforts;
          const reasoningEfforts = Array.isArray(efforts)
            ? [...new Set(efforts.flatMap(value => {
                const effort = asString(asRecord(value)?.reasoningEffort);
                return effort ? [effort] : [];
              }))]
            : [];
          const quotaBuckets = resolveCodexModelQuotaBuckets(id);
          const contextWindowTokens = configWindow ?? positiveSafeInt(row?.contextWindow) ??
            positiveSafeInt(row?.context_window) ?? positiveSafeInt(row?.modelContextWindow);
          models.push({ id, ...(label && { label }), reasoningEfforts,
            ...(quotaBuckets && { quotaBuckets }), ...(contextWindowTokens !== undefined && { contextWindowTokens }) });
        }
        cursor = asString(page.nextCursor) ?? undefined;
        if (cursor && cursors.has(cursor)) throw unavailable("Codex repeated a model list cursor.");
        if (cursor) cursors.add(cursor);
      } while (cursor);
    } finally {
      peer.close();
      await stopOwned(child);
    }
    // The app-server can refresh the cache while it serves model/list.
    if (configWindow === undefined) {
      for (const home of codexHome === nativeDir ? [codexHome] : [codexHome, nativeDir]) {
        const missing = models.filter(model => model.contextWindowTokens === undefined);
        if (missing.length === 0) break;
        const cache = await readCodexModelsCacheContextWindows(home);
        for (const model of missing) {
          const tokens = cache.get(model.id);
          if (tokens !== undefined) model.contextWindowTokens = tokens;
        }
      }
    }
    return { models, grouping: "none", source: "protocol" };
  }

  async openSession(options: HarnessSessionOptions): Promise<HarnessSession> {
    const mcp = buildCodexMcp(options.mcpServers);
    const explicitHome = options.environment?.configDir ?? options.environment?.homeDir;
    const effectiveHome = resolve(codexHistoryHome(options.environment));
    let cleanupSkills: (() => Promise<void>) | undefined;
    if (options.assessmentWorkspace && options.skills?.length) {
      const links = await mountAssessmentSkills(await realpath(options.cwd), options.skills);
      cleanupSkills = composeTuiCleanups(links.map(link => () => rm(link, { force: true })));
    } else if (!explicitHome && !options.omitTools && options.skills?.length) {
      cleanupSkills = await mountCodexSkills(effectiveHome, options.skills);
    }
    try {
      const launch = await this.prepareLaunch(
        explicitHome || options.assessmentWorkspace ? options : { ...options, skills: undefined },
        mcp,
      );
      return await this.openPreparedSession(options, launch, mcp, effectiveHome, cleanupSkills);
    } catch (error) {
      await cleanupSkills?.().catch(() => undefined);
      throw error;
    }
  }

  private async openPreparedSession(
    options: HarnessSessionOptions, launch: HarnessLaunchPlan, mcp: ReturnType<typeof buildCodexMcp>,
    effectiveHome: string, cleanupSkills?: () => Promise<void>,
  ): Promise<HarnessSession> {
    const configuredMcpServers = new Set(
      (options.mcpServers ?? []).map((server) => server.name.trim()).filter(Boolean),
    );
    const threadSettings: Record<string, unknown> = { cwd: launch.cwd };
    const restricted = options.assessmentWorkspace || options.omitTools;
    const permissionMode = restricted ? undefined : options.permissionMode;
    const explicitPermissionMode = Boolean(permissionMode && permissionMode !== "inherit");
    if (restricted) {
      threadSettings.approvalPolicy = "never";
    } else if (permissionMode && permissionMode !== "inherit") {
      threadSettings.approvalPolicy = { "read-only": "never", edits: "on-request", "full-access": "never" }[permissionMode];
    }
    if (!restricted) {
      const sandbox = hasOuterWriteBoundary(launch.env)
        ? "danger-full-access"
        : permissionMode && permissionMode !== "inherit"
          ? { "read-only": "read-only", edits: "workspace-write", "full-access": "danger-full-access" }[permissionMode]
          : undefined;
      if (sandbox) threadSettings.sandbox = sandbox;
    }
    if (options.model) threadSettings.model = options.model;
    if (options.systemPrompt) threadSettings.developerInstructions = options.systemPrompt;
    const contextConfig = codexContextWindowConfig(options.contextWindowTokens);
    if (mcp || options.modelEndpoint || contextConfig) {
      threadSettings.config = {
        ...mcp?.config,
        ...contextConfig,
        ...((mcp || options.modelEndpoint) && { "shell_environment_policy.exclude": [
          ...(mcp ? ["VORTEX_CODEX_MCP_*"] : []),
          ...(options.modelEndpoint ? ["HIKOO_GATEWAY_API_KEY"] : []),
        ] }),
      };
    }

    const accountFingerprint = options.modelEndpoint ? null : await readCodexAccountFingerprint({ environment: { env: launch.env } });
    const { child, peer } = await spawnCodexAppServer({
      launch,
      timeoutMs: options.timeoutMs,
      configuredMcpServers,
    });

    let threadId: string | null = null;
    let mcpProxy: CodexStdioMcpProxy | undefined;
    try {
      if (options.assessmentWorkspace || options.omitTools) {
        const current = asRecord(await peer.call("config/read", { cwd: launch.cwd }));
        const config = asRecord(current?.config);
        const features = asRecord(config?.features);
        const agents = asRecord(config?.agents);
        if (agents?.enabled === true || (!mcp && features?.code_mode_host === true) ||
            config?.default_permissions !== "hikoo-assessment" || features?.multi_agent === true || features?.multi_agent_v2 === true ||
            (options.omitTools && (features?.shell_tool !== false || features.unified_exec !== false))) {
          throw failedPrecondition("Codex did not apply the restricted assessment profile.");
        }
        const inherited = Object.keys(asRecord(config.mcp_servers) ?? {}).filter(name => !configuredMcpServers.has(name));
        const threadConfig = asRecord(threadSettings.config) ?? {};
        threadSettings.config = { ...threadConfig, mcp_servers: {
          ...Object.fromEntries(inherited.map(name => [name, { enabled: false }])),
          ...asRecord(threadConfig.mcp_servers),
        } };
      }
      let threadModel: string | undefined;
      let rolloutPath: string | undefined;
      let conn: AppServerConn | null = null;
      if (options.action === "resume") {
        const requestedId = options.nativeSessionId?.trim();
        if (!requestedId) {
          throw invalidArgument("Resuming a Codex session requires nativeSessionId.");
        }
        // Verify thread exists without holding a writer lock while idle so Codex Desktop stays interactive.
        const read = await peer.call("thread/read", {
          threadId: requestedId,
          includeTurns: false,
        });
        const thread = asRecord(asRecord(read)?.thread);
        threadId = asString(thread?.id);
        threadModel = asString(asRecord(read)?.model) ?? asString(thread?.model) ?? undefined;
        rolloutPath = asString(thread?.path) ?? undefined;
      } else {
        const rawResult = await peer.call("thread/start", threadSettings);
        const thread = asRecord(asRecord(rawResult)?.thread);
        threadId = asString(thread?.id);
        threadModel = asString(asRecord(rawResult)?.model) ?? asString(thread?.model) ?? undefined;
        rolloutPath = asString(thread?.path) ?? undefined;
        const sessionTitle = options.title?.replace(/[\r\n\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
        if (threadId && sessionTitle) {
          await peer.call("thread/name/set", { threadId, name: sessionTitle }).catch(() => undefined);
        }
        conn = { child, peer, externalWriter: false, accountFingerprint };
      }

      if (!threadId) {
        throw unavailable("Codex app-server did not return a thread id.");
      }
      const commandSkills = restricted ? undefined : await discoverCodexCommandSkills(peer, launch.cwd);
      const commandSkillsFingerprint = commandSkills && await fingerprintCodexSkillInputs(launch, commandSkills);
      if (!conn) {
        peer.close();
        await stopOwned(child).catch(() => {});
      }

      if (this.mcpHost) {
        const hostMcp = options.mcpServers?.find(
          (s): s is Extract<HarnessMcpServer, { transport: "stdio" }> =>
            s.transport === "stdio" && isCodexHostMcpName(s.name),
        );
        if (hostMcp && isCodexHostMcpName(hostMcp.name)) {
          await this.mcpHost.start();
          await this.mcpHost.ensureCodexConfig(effectiveHome, hostMcp.name);
          mcpProxy = await CodexStdioMcpProxy.spawn(hostMcp, launch.env);
          await this.mcpHost.register(threadId, mcpProxy);
        }
      }

      const registeredProxy = mcpProxy;
      return new CodexAppServerSession({
        conn,
        nativeSessionId: threadId,
        launch,
        threadSettings,
        configuredMcpServers,
        commandSkills,
        commandSkillsFingerprint,
        assessmentReply: options.assessmentWorkspace || options.omitTools,
        timeoutMs: options.timeoutMs,
        model: options.model,
        threadModel,
        rolloutPath,
        reasoningEffort: options.reasoningEffort,
        cleanupSkills,
        onCloseCleanup: registeredProxy
          ? async () => {
              this.mcpHost?.unregister(threadId!, registeredProxy);
              await registeredProxy.close().catch(() => undefined);
            }
          : undefined,
        pollIntervalMs: this.pollIntervalMs,
        idleTimeoutMs: this.options.idleTimeoutMs,
        isGateway: Boolean(options.modelEndpoint),
        explicitPermissionMode,
      });
    } catch (error) {
      peer.close();
      await stopOwned(child).catch(() => undefined);
      if (mcpProxy && threadId) this.mcpHost?.unregister(threadId, mcpProxy);
      await mcpProxy?.close().catch(() => undefined);
      throw error;
    }
  }
}

export function createCodexAdapter(options?: CodexAdapterOptions): CodexAdapter {
  return new CodexAdapter(options);
}

export const codexAdapterPlugin: PluginModule = {
  manifest: createRequire(import.meta.url)("../plugin.json"),
  activate(context) {
    const adapter = createCodexAdapter({
      runtimeDir: context.homeDir ? join(context.homeDir, "runtime") : undefined,
    });
    void adapter.mcpHost?.start().catch(() => undefined);
    const instance = serveHarnessAdapter(adapter, context);
    const originalDispose = instance.dispose;
    return {
      ...instance,
      methods: {
        ...instance.methods,
        "adapter.session.archive": (params) => adapter.archiveSession(params as unknown as HarnessArchiveSessionOptions),
      },
      async dispose() {
        try {
          await originalDispose?.();
        } finally {
          await adapter.dispose();
        }
      },
    };
  },
};

export default codexAdapterPlugin;
