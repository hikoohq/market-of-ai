import { prepareTuiMcpProfile, prepareTuiPromptFile, tuiMcpUnsupported } from "@hikoo-ext/cli-tui-core";
import { mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import {
  registerErrorRefs,
  HARNESS_ADAPTER_CAPABILITY,
  PLUGIN_MANIFEST_VERSION,
  PLUGIN_PROTOCOL_MAJOR,
  classifyHarnessInstallSource,
  failedPrecondition,
  formatHarnessInstallName,
  harnessAppBundlePath,
  notSupported,
  invalidArgument,
  isValidHikooId,
  nameDiscoveredHarnessInstallations,
  unavailable,
  type HarnessAdapter,
  type HarnessCapabilities,
  type HarnessInstallation,
  type HarnessLaunchPlan,
  type HarnessListModelsOptions,
  type HarnessListModelsResult,
  type HarnessListNativeSessionsOptions,
  type HarnessNativeSessionSummary,
  type HarnessOpenDesktopOptions,
  type HarnessOpenDesktopResult,
  type HarnessReadHistoryOptions,
  type HarnessRecoverOptions,
  type HarnessRecoverResult,
  type HarnessSession,
  type HarnessSessionOptions,
  type HarnessTuiPrepareOptions,
  type PluginModule,
} from "@hikoo-core/ai-law-contracts";
import { ensureDir, findPathExecutables, isExecutableFile, quitMacApp, runProcess } from "@hikoo-core/ai-tide-core";
import { acpSessionPermissions, adapterMethods, buildAcpMcpServers, captureAcpCommands, composeTuiCleanups, connectAcpStdio,
  createTuiTempDir, DEFAULT_ACP_SESSION_OPEN_TIMEOUT_MS, discoverStandardNativeAssets, effectiveSessionPermissionMode,
  extractAcpUsageUpdate, isConfiguredAcpMcpPermission, prepareStandardCliTuiLaunch, serveHarnessAdapter,
  probeCliVersion, stopAcpAfterSessionOpenFailure, withAcpColdStartRetry, type AcpUsageUpdate } from "@hikoo-core/ai-tide-core/adapter";
import { KimiAuthController } from "./auth.js";
import { KimiDaimonSession, readDaimonHistory } from "./daimon-session.js";
import { findDaimonConversation } from "./daimon-store.js";
import { kimiLocation, kimiLoginStatus, shareKimiLogin } from "./location.js";
import { KimiAcpSession } from "./session.js";
import { findKimiCliWire, hasKimiGatewaySession, listKimiCliSessions, readKimiCliHistory } from "./history.js";
import { prepareKimiGatewayHome } from "./gateway.js";
import { prepareKimiDaimonMcp } from "./daimon-mcp.js";
import { readDaimonConfig } from "./daimon-config.js";
import { readKimiUsage } from "./usage.js";
import {
  asRecord,
  asString,
  isKimiDaimonEntry,
  KIMI_APP_DAIMON_REL,
  KIMI_TARGET_ID,
  kimiEnv,
  kimiExtraDirs,
  kimiIdentityProfile,
  nativeKimiDir,
  resolveKimiEntryPath,
} from "./shared.js";
import { PLUGIN_ERROR_REGISTRY } from "./error-registry.js";

registerErrorRefs(PLUGIN_ERROR_REGISTRY);


export { KIMI_TARGET_ID };

const CLI_VERSION_RANGE = ">=0.1.0";
const installNames = { appBaseName: "Kimi", cliName: "Kimi CLI" };
function kimiPermissionArgs(options: HarnessSessionOptions): string[] {
  const mode = effectiveSessionPermissionMode(options);
  if (mode === "read-only") return ["--plan"];
  if (mode === "full-access") return ["--yolo"];
  return [];
}
const desktopAppPaths = (home: string) => [join(home, "Applications", "Kimi.app"), "/Applications/Kimi.app"];

async function findKimiDesktopApp(home: string, entryPath: string): Promise<string | undefined> {
  const selected = harnessAppBundlePath(entryPath);
  if (selected && !await isExecutableFile(join(selected, KIMI_APP_DAIMON_REL))) return;
  for (const path of selected ? [selected] : desktopAppPaths(home)) {
    const plist = join(path, "Contents", "Info.plist");
    try { await stat(plist); } catch { continue; }
    const executable = await runProcess("/usr/bin/plutil", ["-extract", "CFBundleExecutable", "raw", plist], { timeoutMs: 3_000 });
    const name = executable.stdout.trim();
    if (executable.code === 0 && name && basename(name) === name && await isExecutableFile(join(path, "Contents", "MacOS", name)))
      return path;
  }
}

const KIMI_CAPABILITIES: HarnessCapabilities = Object.freeze<HarnessCapabilities>({
  permissionModes: ["read-only", "full-access"],
  openTui: true,
  tuiResume: true,
  openDesktop: process.platform === "darwin",
  openDesktopPlatforms: ["darwin"],
  openDesktopDirectory: false,
  recoveryActions: process.platform === "darwin" ? ["reopen-desktop"] : [],
  releaseTier: "ga",
  detect: true,
  launch: true,
  resume: true,
  interrupt: true,
  history: true,
  mcp: true,
  skills: true,
  skillInjection: "native-directory",
  modelOverride: true,
  isolatedProfile: true,
  identityLogin: true,
  subscriptionOAuth: false,
  steer: false,
  supportedModelProtocols: ["openai-chat", "anthropic-messages"],
  appBundleEntries: [KIMI_APP_DAIMON_REL],
});

export function parseKimiVersion(output: string): string | null {
  if (/\b(?:codex(?:-cli)?|claude|opencode|zcode|GitHub Copilot CLI)\b/i.test(output)) return null;
  const match = /\bv?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/.exec(output);
  return match?.[1] ?? null;
}

async function readDaimonBundleVersion(entryPath: string): Promise<string | null> {
  const pkgPath = resolve(dirname(entryPath), "..", "app", "daimon", "package.json");
  try {
    const pkg = asRecord(JSON.parse(await readFile(pkgPath, "utf8")));
    return asString(pkg?.version);
  } catch {
    return null;
  }
}

export class KimiAdapter implements HarnessAdapter {
  readonly cliVersionRange = CLI_VERSION_RANGE;
  readonly targetId = KIMI_TARGET_ID;
  readonly displayName = "Kimi";
  readonly kind = "cli" as const;
  readonly capabilities = { ...KIMI_CAPABILITIES, workspaceSandboxLaunch: true };
  readonly loginSharing = "link" as const;

  private readonly auth = new KimiAuthController();
  resolveLocation = kimiLocation;
  shareLogin = shareKimiLogin;
  loginStatus = kimiLoginStatus;
  readUsage = readKimiUsage;
  authStart = (options: Parameters<KimiAuthController["start"]>[0]) => this.auth.start(options);
  authCancel = (options: Parameters<KimiAuthController["cancel"]>[0]) => this.auth.cancel(options);
  authLogout = (options: Parameters<KimiAuthController["logout"]>[0]) => this.auth.logout(options);
  onAuthEvent = (listener: Parameters<KimiAuthController["onEvent"]>[0]) => this.auth.onEvent(listener);

  constructor(private readonly runDesktopProcess = runProcess) {}

  discoverNativeAssets() {
    const nativeDir = nativeKimiDir();
    return discoverStandardNativeAssets({
      skillDirs: [join(nativeDir, "skills"), join(homedir(), ".agents", "skills")],
      mcpFiles: [join(nativeDir, "mcp.json"), join(nativeDir, "daimon", "runtime", "kimi-code", "home", "mcp.json")],
    });
  }

  async listModels({ entryPath, environment, timeoutMs = 5_000 }: HarnessListModelsOptions): Promise<HarnessListModelsResult> {
    const command = resolveKimiEntryPath(entryPath);
    const env = kimiEnv(command, environment);
    const desktop = isKimiDaimonEntry(command);
    let config: Record<string, unknown> | null;
    if (desktop) {
      config = asRecord((await readDaimonConfig(env.DAIMON_CONFIG_PATH))?.model);
    } else {
      const configDir = env.KIMI_SHARE_DIR ?? nativeKimiDir(command, env.HOME);
      const result = await runProcess(command, ["provider", "list", "--json"], {
        cwd: env.HOME, env: { ...env, KIMI_SHARE_DIR: configDir, KIMI_CODE_HOME: configDir }, timeoutMs,
      });
      if (result.code !== 0 || result.timedOut) throw unavailable("Kimi could not list models.");
      try {
        config = asRecord(JSON.parse(result.stdout));
      } catch {
        throw unavailable("Kimi returned an invalid model catalog.");
      }
    }
    const models = Object.entries(asRecord(config?.models) ?? {}).flatMap(([id, value]) => {
      const row = asRecord(value);
      const providerId = asString(row?.provider);
      if (!id.trim() || !asString(row?.model)) return [];
      const label = asString(row?.displayName);
      const efforts = row?.supportEfforts;
      return [{ id, ...(providerId && { providerId }), ...(label && { label }), ...(Array.isArray(efforts) && {
        reasoningEfforts: [...new Set(efforts.flatMap(value => asString(value) ?? []))],
      }) }];
    });
    return { models, grouping: "provider", source: desktop ? "config" : "cli" };
  }

  async discover(): Promise<HarnessInstallation[]> {
    const names = ["kimi", "kimi-code"], extraDirs = kimiExtraDirs();
    const executables = process.platform === "win32" ? await findPathExecutables(names, { extraDirs })
      : [...(process.env.PATH ?? "").split(delimiter).filter(Boolean), ...extraDirs].flatMap(dir => names.map(name => resolve(dir, name)));
    const candidates = [
      ...(process.platform === "darwin" ? desktopAppPaths(homedir()).map(app => join(app, KIMI_APP_DAIMON_REL)) : []),
      ...executables,
    ];
    const seen = new Set<string>();
    const unique: string[] = [];
    for (const candidate of candidates) {
      if (!(await isExecutableFile(candidate))) continue;
      const canonical = await realpath(candidate).catch(() => resolve(candidate));
      if (seen.has(canonical)) continue;
      seen.add(canonical);
      unique.push(candidate);
    }
    return nameDiscoveredHarnessInstallations(await Promise.all(unique.map(entry => this.probe(entry))), installNames);
  }

  async probe(entryPath: string): Promise<HarnessInstallation> {
    const target = resolveKimiEntryPath(entryPath);
    const resolved = await realpath(target).catch(() => target);
    const source = classifyHarnessInstallSource(target, resolved);
    const daimon = isKimiDaimonEntry(target) || isKimiDaimonEntry(resolved);
    const desktopEntry = harnessAppBundlePath(target) ? target : resolved;
    const openDesktop = this.capabilities.openDesktop === true && Boolean(await findKimiDesktopApp(homedir(), desktopEntry));
    const base = { targetId: this.targetId, displayName: formatHarnessInstallName(installNames, source), kind: this.kind,
      entryPath: target, configDir: nativeKimiDir(target) };
    const unavailable = { ...base, available: false, capabilities: { openTui: false, tuiResume: false, openDesktop,
      openDesktopDirectory: false, identityLogin: false, supportedModelProtocols: [], ...(daimon && { permissionModes: [] }) } };
    const capabilities = { openTui: !daimon, tuiResume: !daimon, openDesktop, openDesktopDirectory: false,
      identityLogin: !daimon, ...(daimon && { supportedModelProtocols: [], permissionModes: [] }) };
    if (!daimon) {
      const probe = await probeCliVersion(target, parseKimiVersion);
      return probe.available ? { ...base, ...probe, capabilities } : { ...unavailable, ...probe };
    }
    if (!(await isExecutableFile(target))) {
      return { ...unavailable, version: null, reason: "ENTRY_NOT_EXECUTABLE" };
    }
    const bundleVersion = await readDaimonBundleVersion(resolved);
    if (bundleVersion) return { ...base, version: bundleVersion, available: true, capabilities };
    const result = await runProcess(resolved, ["status", "--json"], { env: kimiEnv(resolved), timeoutMs: 8_000 });
    if (result.timedOut && await isExecutableFile(target)) return { ...base, version: null, available: true, capabilities };
    const version = parseKimiVersion(`${result.stdout}\n${result.stderr}`);
    if (!version) {
      return {
        ...unavailable,
        version: null,
        reason: "VERSION_NOT_RECOGNIZED",
      };
    }
    return { ...base, version, available: true, capabilities };
  }

  private async requireDesktopApp(installation: HarnessInstallation) {
    if (!this.capabilities.openDesktop) throw notSupported("Opening Kimi Desktop requires macOS.");
    const entry = harnessAppBundlePath(installation.entryPath) ? installation.entryPath : await realpath(installation.entryPath).catch(() => installation.entryPath);
    const app = await findKimiDesktopApp(homedir(), entry);
    if (!app) throw failedPrecondition(harnessAppBundlePath(entry) ? "The selected Kimi Desktop app is unavailable." : "Kimi Desktop app is not installed.",
      { code: "DESKTOP_APP_NOT_INSTALLED" });
    return app;
  }

  private async launchDesktop(app: string): Promise<HarnessOpenDesktopResult> {
    const result = await this.runDesktopProcess("/usr/bin/open", ["-a", app]);
    if (result.code !== 0 || result.error || result.timedOut) throw failedPrecondition("Could not open Kimi Desktop.");
    return { opened: true };
  }

  async openDesktop(options: HarnessOpenDesktopOptions): Promise<HarnessOpenDesktopResult> {
    return this.launchDesktop(await this.requireDesktopApp(options.installation));
  }

  async recover(options: HarnessRecoverOptions): Promise<HarnessRecoverResult> {
    const { action } = options;
    if (action !== "reopen-desktop" || !this.capabilities.openDesktop) throw notSupported("Host recovery unavailable.");
    const app = await this.requireDesktopApp(options.installation);
    if (!await quitMacApp(app, { byBundleId: false, run: this.runDesktopProcess }))
      throw failedPrecondition("Kimi Desktop did not quit.", { code: "DESKTOP_QUIT_TIMEOUT" });
    await this.launchDesktop(app);
    return { recovered: true, action };
  }

  async prepareLaunch(options: HarnessSessionOptions): Promise<HarnessLaunchPlan> {
    const environment = options.environment;
    for (const dir of new Set([environment?.homeDir, environment?.configDir, environment?.dataDir, environment?.tempDir])) {
      if (dir) await ensureDir(dir);
    }
    const command = resolveKimiEntryPath(options.entryPath);
    if (isKimiDaimonEntry(command) && options.modelEndpoint) {
      throw notSupported("Kimi Desktop uses its configured provider. Gateway routing requires the Kimi CLI.");
    }
    const env = kimiEnv(command, environment);
    const daimon = isKimiDaimonEntry(command);
    const permissionArgs = kimiPermissionArgs(options);
    if (daimon && permissionArgs.length) throw notSupported("Execution permission modes require the standalone Kimi CLI.");
    const args = daimon ? ["run"] : [...permissionArgs, "acp"];
    const { HIKOO_SANDBOX_EXEC: launcher, HIKOO_SANDBOX_WRITE_BOUNDARY: _writeBoundary, HIKOO_SANDBOX_TMP_ROOT: _tempRoot, ...childEnv } = env;
    return { command: launcher ?? command, args: launcher ? [command, ...args] : args, cwd: resolve(options.cwd), env: childEnv };
  }

  async prepareTuiLaunch(prepareOptions: HarnessTuiPrepareOptions) {
    const { options, sandboxTempRoot } = prepareOptions;
    const entry = await realpath(options.entryPath).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return options.entryPath;
      throw error;
    });
    if ([options.entryPath, entry].some(path => isKimiDaimonEntry(path) || path.toLowerCase().endsWith(".app")))
      throw notSupported("Kimi Desktop cannot open a terminal session. Select the standalone kimi CLI.");
    const env = kimiEnv(options.entryPath, options.environment);
    const args: string[] = [];
    if (options.nativeSessionId) args.push("-S", options.nativeSessionId);
    args.push(...kimiPermissionArgs(options));
    for (const dir of options.extraDirs ?? []) args.push("--add-dir", resolve(options.cwd, dir));
    const endpoint = options.modelEndpoint;
    const identity = kimiIdentityProfile(options.environment);
    if (!identity && options.mcpServers?.length) throw tuiMcpUnsupported();
    if (endpoint && options.nativeSessionId &&
        (!identity || !await hasKimiGatewaySession(identity, options.nativeSessionId, options.cwd)))
      throw failedPrecondition("Kimi gateway session history is unavailable in this identity.",
        { code: "KIMI_GATEWAY_HISTORY_UNAVAILABLE" });
    const cleanups: (() => Promise<void>)[] = [];
    try {
      let model = options.model;
      if (endpoint) {
        const gateway = await prepareKimiGatewayHome(endpoint, model, {
          ...options.environment, tempDir: sandboxTempRoot ?? options.environment?.tempDir,
        });
        gateway.apply(env);
        cleanups.push(gateway.cleanup);
        model = gateway.model;
      }
      if (model) args.push("-m", model);
      if (identity && env.KIMI_CODE_HOME && env.KIMI_CODE_HOME !== nativeKimiDir()) {
        const prompt = await prepareTuiPromptFile(prepareOptions, join(env.KIMI_CODE_HOME, "AGENTS.md"));
        if (prompt) cleanups.push(prompt.cleanup);
      }
      if (options.mcpServers?.length) {
        const file = join(env.KIMI_CODE_HOME ?? nativeKimiDir(), "mcp.json");
        const cleanup = await prepareTuiMcpProfile(prepareOptions, file, "mcpServers", identity,
          servers => Object.fromEntries(Object.entries(servers).map(([name, { type, ...server }]) =>
            [name, type === "sse" ? { ...server, transport: "sse" } : server])));
        if (cleanup) cleanups.push(cleanup);
      }
      let skillMountDir: string | undefined;
      if (options.skills?.length) {
        const root = sandboxTempRoot ?? options.environment?.tempDir;
        const skill = await createTuiTempDir(root ? await ensureDir(root) : undefined);
        cleanups.push(skill.cleanup);
        skillMountDir = join(skill.dir, "skills");
        args.push("--skills-dir", skillMountDir);
      }
      return await prepareStandardCliTuiLaunch({ prepareOptions, env, args, skillMountDir, cleanups });
    } catch (error) {
      await composeTuiCleanups(cleanups)?.().catch(() => undefined);
      throw error;
    }
  }

  async openSession(options: HarnessSessionOptions): Promise<HarnessSession> {
    if (!isKimiDaimonEntry(resolveKimiEntryPath(options.entryPath))) {
      return withAcpColdStartRetry(() => this.openAcpAttempt(options), { resume: options.action === "resume" });
    }
    const plan = await this.prepareLaunch(options);
    if (options.skills?.length) throw notSupported("Skill mounts require Kimi Code CLI.", { code: "ADAPTER_SKILLS_UNSUPPORTED" });
    if (options.action === "resume" && !options.nativeSessionId) throw invalidArgument("Kimi Daimon resume requires a conversation key.");
    const mcp = await prepareKimiDaimonMcp(plan.env.KIMI_SHARE_DIR, options.mcpServers);
    try {
      const conversation = options.action === "resume"
        ? await findDaimonConversation(plan.env.KIMI_SHARE_DIR, options.nativeSessionId!, plan.cwd)
        : undefined;
      return new KimiDaimonSession(plan, conversation, options.model, options.reasoningEffort,
        options.environment?.env?.HIKOO_SANDBOX_TMP_ROOT, mcp.cleanup, options.systemPrompt?.trim());
    } catch (error) {
      await mcp.cleanup();
      throw error;
    }
  }

  private async openAcpAttempt(options: HarnessSessionOptions): Promise<HarnessSession> {
    const plan = await this.prepareLaunch(options);
    const sessionOpenTimeoutMs = options.timeoutMs ?? DEFAULT_ACP_SESSION_OPEN_TIMEOUT_MS;
    let gatewayHome: Awaited<ReturnType<typeof prepareKimiGatewayHome>> | undefined;
    let skillRoot: string | undefined;
    const cleanup = async () => {
      try { await gatewayHome?.cleanup(); } finally {
        if (skillRoot) await rm(skillRoot, { recursive: true, force: true });
      }
    };
    let connection: Awaited<ReturnType<typeof connectAcpStdio>>;
    try {
      if (options.skills?.length) {
        skillRoot = await mkdtemp(join(options.environment?.tempDir ?? tmpdir(), "kimi-skills-"));
        for (const { name, dirPath } of options.skills) {
          if (!isValidHikooId(name)) throw invalidArgument("Kimi received an invalid Skill name.");
          await symlink(resolve(dirPath), join(skillRoot, name), "junction");
        }
        plan.args.splice(plan.args.length - 1, 0, "--skills-dir", skillRoot);
      }
      if (options.modelEndpoint) {
        gatewayHome = await prepareKimiGatewayHome(options.modelEndpoint, options.model, options.environment);
        gatewayHome.apply(plan.env);
      }
      connection = await connectAcpStdio(plan, { label: this.displayName, timeoutMs: options.timeoutMs ?? 12_000, onStop: cleanup });
    } catch (error) {
      await cleanup().catch(() => undefined);
      throw error;
    }
    const commands = captureAcpCommands(connection.peer);
    try {
      const configuredMcpServers = new Set((options.mcpServers ?? []).map(server => server.name).filter(Boolean));
      const mcpServers = await buildAcpMcpServers(options.mcpServers, {
        label: this.displayName,
        cwd: plan.cwd,
        env: plan.env,
        extraDirs: kimiExtraDirs(),
        agentCapabilities: connection.agentCapabilities,
      });
      const resume = options.action === "resume" && Boolean(options.nativeSessionId?.trim());
      const systemPrompt = options.systemPrompt?.trim();
      const capabilities = connection.agentCapabilities;
      const sessionCaps = asRecord(capabilities?.sessionCapabilities);
      const antigravity = asRecord(asRecord(capabilities?._meta)?.antigravity);
      const nativeSystemPrompt = asRecord(sessionCaps?.systemPrompt) !== null || Boolean(asRecord(antigravity?.systemPrompt)?.append);
      const params = { cwd: plan.cwd, mcpServers, ...(nativeSystemPrompt && systemPrompt && {
        systemPrompt: { mode: "append", content: [{ type: "text", text: systemPrompt }] },
      }) };
      let initialUsage: AcpUsageUpdate | undefined;
      let res: unknown;
      if (resume) {
        const requested = options.nativeSessionId!.trim();
        const offReplay = connection.peer.onNotification("session/update", (notif) => {
          if (notif.sessionId !== requested) return;
          const extracted = extractAcpUsageUpdate(notif.update);
          if (extracted) initialUsage = { ...initialUsage, ...extracted };
        });
        try {
          res = await connection.peer.call("session/resume", { ...params, sessionId: requested }, sessionOpenTimeoutMs);
        } finally {
          offReplay();
        }
      } else {
        res = await connection.peer.call("session/new", params, sessionOpenTimeoutMs);
      }
      const attached = asRecord(res);
      const nativeSessionId = (resume ? options.nativeSessionId!.trim() : asString(attached?.sessionId));
      if (!nativeSessionId) throw unavailable("Kimi did not return an ACP sessionId.");
      let configOptions: unknown[] = Array.isArray(attached?.configOptions) ? attached.configOptions : [];
      const setOption = async (configId: string, value: string) => {
        const reportedValue = () => configOptions.map(asRecord).find(row => row?.id === configId)?.currentValue;
        if (reportedValue() === value) return false;
        const updated = asRecord(await connection.peer.call("session/set_config_option", { sessionId: nativeSessionId, configId, value }));
        if (Array.isArray(updated?.configOptions)) configOptions = updated.configOptions;
        if (reportedValue() !== value)
          throw failedPrecondition(`Kimi did not apply the requested ${configId} setting.`);
        return true;
      };
      if (!options.modelEndpoint) {
        const model = asString(options.model);
        if (model && await setOption("model", model)) initialUsage = undefined;
      }
      const effort = asString(options.reasoningEffort);
      if (effort && effort !== "default") {
        const hasThinking = configOptions.map(asRecord).some(row => row?.id === "thinking");
        if (!options.modelEndpoint || hasThinking) await setOption("thinking", effort);
      }
      return new KimiAcpSession(connection, nativeSessionId, {
        locateFile: () => findKimiCliWire(plan.env.KIMI_CODE_HOME ?? plan.env.KIMI_SHARE_DIR ?? nativeKimiDir(options.entryPath, plan.env.HOME), nativeSessionId, plan.cwd),
        model: options.model,
        firstTurnSystemPrompt: !resume && !nativeSystemPrompt ? systemPrompt : undefined,
        configOptions,
        initialUsage,
        initialCommands: commands.read(nativeSessionId, attached),
        ...acpSessionPermissions(options, params => isConfiguredAcpMcpPermission(params, configuredMcpServers)),
      });
    } catch (error) {
      throw await stopAcpAfterSessionOpenFailure(connection, error, {
        label: this.displayName, sessionOpenTimeoutMs, usingGateway: Boolean(options.modelEndpoint), mcpServers: options.mcpServers,
      });
    } finally {
      commands.dispose();
    }
  }

  async readHistory(options: HarnessReadHistoryOptions) {
    const entry = resolveKimiEntryPath(options.entryPath);
    if (!isKimiDaimonEntry(entry)) return readKimiCliHistory(options);
    const env = kimiEnv(entry, options.environment);
    const conversation = await findDaimonConversation(env.KIMI_SHARE_DIR, options.nativeSessionId, options.cwd);
    return readDaimonHistory(conversation, options);
  }

  async listNativeSessions(options: HarnessListNativeSessionsOptions): Promise<HarnessNativeSessionSummary[]> {
    const entry = resolveKimiEntryPath(options.entryPath);
    if (isKimiDaimonEntry(entry)) return [];
    return listKimiCliSessions(options);
  }
}

export function createKimiAdapter(): KimiAdapter {
  return new KimiAdapter();
}

export const kimiAdapterPlugin: PluginModule = {
  manifest: {
    manifestVersion: PLUGIN_MANIFEST_VERSION,
    protocolMajor: PLUGIN_PROTOCOL_MAJOR,
    id: "vortex.adapter.kimi",
    name: "Kimi Adapter",
    version: createRequire(import.meta.url)("../plugin.json").version,
    description: "Harness adapter plugin for Kimi Code CLI (ACP) and Kimi Desktop bundled daimon.",
    kind: "harness-adapter",
    capabilities: [
      {
        name: HARNESS_ADAPTER_CAPABILITY,
        version: 1,
        methods: [...adapterMethods, "adapter.tui.prepare", "adapter.tui.cleanup", "adapter.models.list", "adapter.usage.read", "adapter.session.fileSize"],
      },
    ],
  },
  activate(context) {
    return serveHarnessAdapter(createKimiAdapter(), context);
  },
};

export default kimiAdapterPlugin;
