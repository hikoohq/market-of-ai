import { tuiMcpServers, tuiMcpUnsupported } from "@hikoo-ext/cli-tui-core";
import { mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, join, resolve } from "node:path";
import {
  HARNESS_ADAPTER_CAPABILITY,
  PLUGIN_MANIFEST_VERSION,
  PLUGIN_PROTOCOL_MAJOR,
  classifyHarnessInstallSource,
  failedPrecondition,
  formatHarnessInstallName,
  harnessAppBundlePath,
  invalidArgument,
  isVortexError,
  nameDiscoveredHarnessInstallations,
  notSupported,
  registerErrorRefs,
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
import { ensureDir, findPathExecutables, isExecutableFile, isPathWithin, quitMacApp, runProcess, SerialQueue } from "@hikoo-core/ai-tide-core";
import { adapterMethods, checkNativeSessionId, composeTuiCleanups, discoverStandardNativeAssets, effectiveSessionPermissionMode,
  mountHarnessSkills, pageHistory, probeCliVersion, serveHarnessAdapter, prepareStandardCliTuiLaunch } from "@hikoo-core/ai-tide-core/adapter";
import { ZcodeAuthController } from "./auth.js";
import { prepareZcodeProfile, shareZcodeLogin, zcodeLocation, zcodeLoginStatus } from "./location.js";
import { connectZcodeAppServer, type ZcodeProtocolClient } from "./protocol.js";
import { zcodeProtocolMcpServers } from "./mcp.js";
import { listZcodeModels, prepareZcodeCliConfig, prepareZcodeGatewayConfig, prepareZcodeTuiModelFile, seedZcodeCliConfig } from "./provider.js";
import { ZcodeSession, zcodeNativeCommands } from "./session.js";
import { mapZcodeMessages } from "./transcript.js";
import { readZcodeUsage } from "./usage.js";
import {
  asRecord,
  asString,
  isZcodeScript,
  resolveZcodeEntryPath,
  ZCODE_APP_ENTRY_REL,
  ZCODE_TARGET_ID,
  zcodeCommandAndArgs,
  zcodeEnv,
  zcodeExtraDirs,
} from "./shared.js";
import { PLUGIN_ERROR_REGISTRY } from "./error-registry.js";

registerErrorRefs(PLUGIN_ERROR_REGISTRY);

export { ZCODE_TARGET_ID };

const CLI_VERSION_RANGE = ">=0.16.0";
const installNames = { appBaseName: "ZCode", cliName: "ZCode CLI" };

function dateTime(value: unknown): string | undefined {
  if (typeof value !== "number" && typeof value !== "string") return;
  const date = new Date(value);
  return Number.isFinite(date.valueOf()) ? date.toISOString() : undefined;
}
const desktopAppPaths = (home: string) => [join(home, "Applications", "ZCode.app"), "/Applications/ZCode.app"];

async function findZcodeDesktopApp(home: string, entryPath: string): Promise<string | undefined> {
  const selected = harnessAppBundlePath(entryPath);
  if (selected && !await isExecutableFile(join(selected, ZCODE_APP_ENTRY_REL))) return;
  for (const path of selected ? [selected] : desktopAppPaths(home)) {
    const plist = join(path, "Contents", "Info.plist");
    try { await stat(plist); } catch { continue; }
    const executable = await runProcess("/usr/bin/plutil", ["-extract", "CFBundleExecutable", "raw", plist], { timeoutMs: 3_000 });
    const name = executable.stdout.trim();
    if (executable.code === 0 && name && basename(name) === name && await isExecutableFile(join(path, "Contents", "MacOS", name)))
      return path;
  }
}

const ZCODE_CAPABILITIES: HarnessCapabilities = Object.freeze<HarnessCapabilities>({
  permissionModes: ["read-only", "full-access"],
  openTui: true,
  tuiResume: false,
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
  reasoningEfforts: ["off", "low", "high", "max"],
  isolatedProfile: true,
  identityLogin: true,
  subscriptionOAuth: false,
  steer: false,
  supportedModelProtocols: ["openai-chat", "openai-responses", "anthropic-messages"],
  appBundleEntries: [ZCODE_APP_ENTRY_REL],
});

export function parseZcodeVersion(output: string): string | null {
  if (/\b(?:codex(?:-cli)?|claude|opencode|kimi|GitHub Copilot CLI)\b/i.test(output)) return null;
  const match = /\bv?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/.exec(output);
  return match?.[1] ?? null;
}

export function isSupportedZcodeVersion(version: string): boolean {
  const [major, minor] = version.split(".").map((n) => Number.parseInt(n, 10));
  return Number.isFinite(major) && Number.isFinite(minor) && (major > 0 || minor >= 16);
}

function selectModel(result: Record<string, unknown> | null, { model, reasoningEffort }: HarnessSessionOptions) {
  const requested = model?.trim();
  const effort = reasoningEffort && reasoningEffort !== "default" ? reasoningEffort : undefined;
  if (!requested && !effort) return undefined;
  const settings = asRecord(asRecord(result?.settings)?.model);
  const current = asRecord(settings?.current);
  const choices = (Array.isArray(settings?.available) ? settings.available : []).flatMap((entry: unknown) => {
    const row = asRecord(entry);
    const ref = asRecord(row?.ref);
    const providerId = asString(ref?.providerId);
    const modelId = asString(ref?.modelId);
    return providerId && modelId ? [{ providerId, modelId, reasoning: asRecord(row?.reasoning) }] : [];
  });
  const qualified = choices.filter(row => `${row.providerId}/${row.modelId}` === requested);
  const matches = qualified.length ? qualified : choices.filter(row => requested
    ? row.modelId === requested : row.modelId === current?.modelId && row.providerId === current?.providerId);
  const picked = matches.length === 1 ? matches[0] : undefined;
  if (!picked) throw invalidArgument("Select an available, unambiguous ZCode model.");
  const levels = Array.isArray(picked.reasoning?.levels) ? picked.reasoning.levels : [];
  if (effort && !levels.some((entry: unknown) => asRecord(entry)?.value === effort)) {
    throw invalidArgument("The selected ZCode model does not support this reasoning level.");
  }
  const reasoningLevel = effort ?? asString(picked.reasoning?.defaultLevel);
  const alreadySelected = picked.providerId === current?.providerId && picked.modelId === current?.modelId
    && (!effort || effort === asString(picked.reasoning?.currentLevel));
  if (alreadySelected) return undefined;
  return { providerId: picked.providerId, modelId: picked.modelId, ...(reasoningLevel && { options: { reasoningLevel } }) };
}

type HistoryConnection = {
  key: string;
  controller: AbortController;
  connecting: Promise<ZcodeProtocolClient>;
  client?: ZcodeProtocolClient;
  inFlight: number;
  drained?: () => void;
  idleTimer?: ReturnType<typeof setTimeout>;
  stopping?: Promise<void>;
  shortTmpDir?: string;
};

async function allocateShortMacTmpDir(candidateTmp: string | undefined, sandboxTmpRoot: string | undefined) {
  // macOS sun_path caps ZCode's `$TMPDIR/znr-<uuid>.sock` at 104 bytes.
  if (process.platform === "darwin" && !sandboxTmpRoot && Buffer.byteLength(candidateTmp || tmpdir()) > 54) {
    return mkdtemp("/tmp/hikoo-zc-");
  }
}

export class ZcodeAdapter implements HarnessAdapter {
  readonly cliVersionRange = CLI_VERSION_RANGE;
  readonly targetId = ZCODE_TARGET_ID;
  readonly displayName = "ZCode";
  readonly kind = "cli" as const;
  readonly capabilities = { ...ZCODE_CAPABILITIES, workspaceSandboxLaunch: true };
  readonly loginSharing = "link" as const;

  private readonly auth = new ZcodeAuthController();
  private readonly historyQueue = new SerialQueue();
  private history?: HistoryConnection;
  private disposed = false;
  resolveLocation = zcodeLocation;
  shareLogin = shareZcodeLogin;
  loginStatus = zcodeLoginStatus;
  readUsage = readZcodeUsage;

  constructor(private readonly runDesktopProcess = runProcess, private readonly historyIdleMs = 15_000) {}
  authStart = (options: Parameters<ZcodeAuthController["start"]>[0]) => this.auth.start(options);
  authCancel = (options: Parameters<ZcodeAuthController["cancel"]>[0]) => this.auth.cancel(options);
  authLogout = (options: Parameters<ZcodeAuthController["logout"]>[0]) => this.auth.logout(options);
  onAuthEvent = (listener: Parameters<ZcodeAuthController["onEvent"]>[0]) => this.auth.onEvent(listener);

  discoverNativeAssets() {
    const nativeDir = join(homedir(), ".zcode");
    return discoverStandardNativeAssets({
      skillDirs: [join(nativeDir, "skills"), join(homedir(), ".agents", "skills")],
      mcpFiles: [join(nativeDir, "mcp.json"), join(nativeDir, "cli", "mcp.json"), join(nativeDir, "v2", "mcp.json")],
    });
  }

  async discover(): Promise<HarnessInstallation[]> {
    const extraDirs = zcodeExtraDirs();
    const executables = process.platform === "win32" ? await findPathExecutables(["zcode"], { extraDirs })
      : [...(process.env.PATH ?? "").split(delimiter).filter(Boolean), ...extraDirs].map(dir => resolve(dir, "zcode"));
    const candidates = [
      ...(process.platform === "darwin" ? desktopAppPaths(homedir()).map(app => join(app, ZCODE_APP_ENTRY_REL)) : []),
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
    const target = resolveZcodeEntryPath(entryPath);
    const resolved = await realpath(target).catch(() => target);
    const desktopEntry = harnessAppBundlePath(target) ? target : resolved;
    const openDesktop = this.capabilities.openDesktop === true && Boolean(await findZcodeDesktopApp(homedir(), desktopEntry));
    const base = { targetId: this.targetId, kind: this.kind, entryPath: target, configDir: join(homedir(), ".zcode"),
      displayName: formatHarnessInstallName(installNames, classifyHarnessInstallSource(target, resolved)) };
    const unavailable = { ...base, available: false, capabilities: { openTui: false, tuiResume: false, openDesktop,
      openDesktopDirectory: false, identityLogin: false, supportedModelProtocols: [] } };
    const standalone = !isZcodeScript(target) && !isZcodeScript(resolved);
    let version: string | null;
    if (standalone) {
      const probe = await probeCliVersion(target, parseZcodeVersion);
      if (!probe.available) return { ...unavailable, ...probe };
      version = probe.version;
    } else {
      if (!await isExecutableFile(target)) return { ...unavailable, version: null, reason: "ENTRY_NOT_EXECUTABLE" };
      const { command, args } = zcodeCommandAndArgs(resolved, ["--version"]);
      const result = await runProcess(command, args, { env: zcodeEnv(target), timeoutMs: 8_000 });
      version = result.code === 0 && !result.stdoutTruncated ? parseZcodeVersion(`${result.stdout}\n${result.stderr}`) : null;
      if (!version && !(result.timedOut && await isExecutableFile(target))) {
        return { ...unavailable, version: null, reason: "VERSION_NOT_RECOGNIZED" };
      }
    }
    if (version && !isSupportedZcodeVersion(version)) return { ...unavailable, version, reason: "Supported CLI versions: " + this.cliVersionRange };
    return {
      ...base,
      version,
      available: true,
      capabilities: { openTui: standalone, tuiResume: false, openDesktop, openDesktopDirectory: false, identityLogin: standalone },
    };
  }

  private async requireDesktopApp(installation: HarnessInstallation) {
    if (!this.capabilities.openDesktop) throw notSupported("Opening ZCode Desktop requires macOS.");
    const entry = harnessAppBundlePath(installation.entryPath) ? installation.entryPath : await realpath(installation.entryPath).catch(() => installation.entryPath);
    const app = await findZcodeDesktopApp(homedir(), entry);
    if (!app) throw failedPrecondition(harnessAppBundlePath(entry) ? "The selected ZCode Desktop app is unavailable." : "ZCode Desktop app is not installed.",
      { code: "DESKTOP_APP_NOT_INSTALLED" });
    return app;
  }

  private async launchDesktop(app: string): Promise<HarnessOpenDesktopResult> {
    const result = await this.runDesktopProcess("/usr/bin/open", ["-a", app]);
    if (result.code !== 0 || result.error || result.timedOut) throw failedPrecondition("Could not open ZCode Desktop.");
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
      throw failedPrecondition("ZCode Desktop did not quit.", { code: "DESKTOP_QUIT_TIMEOUT" });
    await this.launchDesktop(app);
    return { recovered: true, action };
  }

  async listModels({ entryPath, environment }: HarnessListModelsOptions): Promise<HarnessListModelsResult> {
    const models = await listZcodeModels(zcodeEnv(entryPath, environment).ZCODE_STORAGE_DIR);
    return { models, grouping: "provider", source: "config" };
  }

  async prepareLaunch(options: HarnessSessionOptions): Promise<HarnessLaunchPlan> {
    const environment = options.environment;
    for (const dir of new Set([environment?.homeDir, environment?.configDir, environment?.dataDir, environment?.tempDir])) {
      if (dir) await ensureDir(dir);
    }
    const cwd = resolve(options.cwd);
    const { command, args } = zcodeCommandAndArgs(options.entryPath, ["app-server", "--stdio"]);
    const env = zcodeEnv(options.entryPath, environment);
    if (options.modelEndpoint && (env.HOME === homedir() || !isPathWithin(env.HOME, env.ZCODE_STORAGE_DIR))) {
      throw failedPrecondition("ZCode gateway sessions require an isolated profile.");
    }
    if (env.HOME !== homedir()) await prepareZcodeProfile(env.ZCODE_STORAGE_DIR);
    const { HIKOO_SANDBOX_EXEC: launcher, HIKOO_SANDBOX_WRITE_BOUNDARY: _writeBoundary, HIKOO_SANDBOX_TMP_ROOT: _tempRoot, ...childEnv } = env;
    return { command: launcher ?? command, args: launcher ? [command, ...args] : args, cwd, env: childEnv };
  }

  async prepareTuiLaunch(prepareOptions: HarnessTuiPrepareOptions) {
    const { options } = prepareOptions;
    const entry = await realpath(options.entryPath).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return options.entryPath;
      throw error;
    });
    if ([options.entryPath, entry].some(path => isZcodeScript(path) || path.toLowerCase().endsWith(".app")))
      throw failedPrecondition("Select the standalone zcode launcher instead of the bundled Agent script.");
    const { env } = await this.prepareLaunch(options);
    const storage = env.ZCODE_STORAGE_DIR;
    const servers = options.mcpServers?.length ? tuiMcpServers(prepareOptions) : undefined;
    const identityRoots = [options.environment?.homeDir, options.environment?.dataDir, options.environment?.configDir];
    if (servers && !identityRoots.some(root => root && resolve(root) !== homedir() && isPathWithin(root, storage)))
      throw tuiMcpUnsupported();
    const mcp = (config: Record<string, unknown>) => {
      if (!servers) return {};
      const existing = asRecord(config.mcp);
      return { mcp: { ...existing, servers: { ...asRecord(existing?.servers), ...servers } },
        features: { ...asRecord(config.features), mcp: true } };
    };
    const cleanups: (() => Promise<void>)[] = [];
    try {
      if (options.modelEndpoint) {
        const gateway = await prepareZcodeGatewayConfig(storage, options.modelEndpoint, options.model, mcp);
        cleanups.push(gateway.restore);
      } else {
        await seedZcodeCliConfig(storage, [storage, join(homedir(), ".zcode")]);
        const model = options.model?.trim();
        if (model) {
          const selected = await prepareZcodeTuiModelFile(env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE, model,
            prepareOptions.sandboxTempRoot ?? options.environment?.tempDir);
          env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE = selected.file;
          cleanups.push(selected.cleanup);
        }
        if (servers || model) {
          const { restore } = await prepareZcodeCliConfig(storage, config => ({
            ...mcp(config), ...(model && { model: { ...asRecord(config.model), main: model } }),
          }));
          cleanups.push(restore);
        }
      }
      const mode = zcodePermissionMode(options);
      return await prepareStandardCliTuiLaunch({ prepareOptions, env, args: mode ? ["--mode", mode] : [],
        skillMountDir: join(storage, "skills"), cleanups });
    } catch (error) {
      await composeTuiCleanups(cleanups)?.().catch(() => undefined);
      throw error;
    }
  }

  async openSession(options: HarnessSessionOptions): Promise<HarnessSession> {
    const plan = await this.prepareLaunch(options);
    const gateway = options.modelEndpoint
      ? await prepareZcodeGatewayConfig(plan.env.ZCODE_STORAGE_DIR, options.modelEndpoint, options.model)
      : undefined;
    let skillCleanup: (() => Promise<void>) | undefined;
    let shortTmpDir: string | undefined;
    const cleanup = async () => {
      await skillCleanup?.();
      if (shortTmpDir) await rm(shortTmpDir, { recursive: true, force: true }).catch(() => undefined);
      await gateway?.restore();
    };
    try {
      shortTmpDir = await allocateShortMacTmpDir(plan.env.TMPDIR, options.environment?.env?.HIKOO_SANDBOX_TMP_ROOT);
      if (shortTmpDir) plan.env.TMPDIR = shortTmpDir;
      if (options.skills?.length) {
        skillCleanup = await mountHarnessSkills(join(plan.env.ZCODE_STORAGE_DIR, "skills"), options.skills);
      }
      if (!gateway) await seedZcodeCliConfig(plan.env.ZCODE_STORAGE_DIR, [plan.env.ZCODE_STORAGE_DIR, join(homedir(), ".zcode")]);
    } catch (error) {
      await cleanup();
      throw error;
    }
    const client = await connectZcodeAppServer(plan, options.timeoutMs ?? 15_000).catch(async (error) => {
      await cleanup();
      throw error;
    });
    try {
      const workspace = { workspacePath: plan.cwd, workspaceKey: plan.cwd };
      const mcpServers = zcodeProtocolMcpServers(options.mcpServers);
      const resume = options.action === "resume" && Boolean(options.nativeSessionId?.trim());
      const mode = zcodePermissionMode(options);
      const res = asRecord(
        resume
          ? await client.call("session/resume", { sessionId: options.nativeSessionId!.trim(), workspace, ...(mcpServers.length && { mcpServers }) })
          : await client.call("session/create", { workspace, ...(mode && { mode }), ...(mcpServers.length && { mcpServers }) }),
      );
      const sessionObj = asRecord(res?.session);
      const nativeSessionId = resume
        ? options.nativeSessionId!.trim()
        : (asString(sessionObj?.sessionId) ?? asString(res?.sessionId));
      if (!nativeSessionId) {
        throw unavailable("ZCode did not return a sessionId.");
      }
      if (resume && mode && sessionObj?.mode !== mode) {
        await client.call("session/setMode", { sessionId: nativeSessionId, mode });
      }
      await client.call("session/subscribe", {
        sessionId: nativeSessionId,
        deliveryKind: "desktop-continuous",
      });
      return new ZcodeSession(client, nativeSessionId, selectModel(res, options), cleanup, async () => {
        try {
          const root = await realpath(join(plan.env.ZCODE_STORAGE_DIR, "cli", "rollout"));
          const file = join(root, `model-io-${checkNativeSessionId(nativeSessionId)}.jsonl`);
          return await realpath(file) === file ? file : undefined;
        } catch { return undefined; }
      }, resume ? undefined : options.systemPrompt?.trim(), zcodeNativeCommands(res));
    } catch (error) {
      await client.stop();
      await cleanup();
      throw error;
    }
  }

  private stopHistory(connection: HistoryConnection): Promise<void> {
    clearTimeout(connection.idleTimer);
    connection.controller.abort();
    return connection.stopping ??= connection.connecting.then(client => client.stop(), () => {}).finally(async () => {
      if (connection.shortTmpDir) await rm(connection.shortTmpDir, { recursive: true, force: true }).catch(() => undefined);
    });
  }

  private acquireHistory(plan: HarnessLaunchPlan, sandboxTmpRoot?: string) {
    const key = JSON.stringify([
      plan.command, plan.args, plan.env.HOME, plan.env.ZCODE_STORAGE_DIR, plan.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE,
    ]);
    return this.historyQueue.run(async () => {
      let connection = this.history;
      if (connection && (connection.key !== key || connection.stopping || connection.client?.isClosed)) {
        if (connection.inFlight && !connection.stopping && !connection.client?.isClosed) {
          const draining = connection;
          await new Promise<void>(resolve => { draining.drained = resolve; });
        }
        await this.stopHistory(connection);
        connection = this.history = undefined;
      }
      if (this.disposed) throw unavailable("ZCode history is closed.");
      const reused = connection !== undefined;
      if (!connection) {
        const controller = new AbortController();
        const opened: HistoryConnection = {
          key, controller, inFlight: 0,
          connecting: Promise.resolve().then(async () => {
            controller.signal.throwIfAborted();
            const launchPlan = { ...plan, env: { ...plan.env } };
            opened.shortTmpDir = await allocateShortMacTmpDir(launchPlan.env.TMPDIR, sandboxTmpRoot);
            if (opened.shortTmpDir) launchPlan.env.TMPDIR = opened.shortTmpDir;
            return connectZcodeAppServer(launchPlan, 12_000, controller.signal);
          }),
        };
        void opened.connecting.then(client => { opened.client = client; }, () => {});
        connection = this.history = opened;
      }
      clearTimeout(connection.idleTimer);
      connection.idleTimer = undefined;
      connection.inFlight++;
      return { connection, reused };
    });
  }

  private releaseHistory(connection: HistoryConnection) {
    if (--connection.inFlight !== 0) return;
    connection.drained?.();
    connection.drained = undefined;
    if (this.disposed || connection.stopping) return;
    const idleTimer = setTimeout(() => {
      void this.historyQueue.run(async () => {
        if (this.history !== connection || connection.idleTimer !== idleTimer || connection.inFlight) return;
        await this.stopHistory(connection);
        this.history = undefined;
      });
    }, this.historyIdleMs).unref();
    connection.idleTimer = idleTimer;
  }

  private async queryHistory<T>(plan: HarnessLaunchPlan, sandboxTmpRoot: string | undefined,
    read: (client: ZcodeProtocolClient) => Promise<T>, retry = true): Promise<T> {
    const { connection, reused } = await this.acquireHistory(plan, sandboxTmpRoot);
    let client: ZcodeProtocolClient | undefined;
    try {
      client = await connection.connecting;
      return await read(client);
    } catch (error) {
      const disconnected = client?.isClosed || (isVortexError(error) && error.code === "TIMEOUT");
      if (!client || disconnected) await this.stopHistory(connection);
      if (!client || !disconnected || !reused || !retry || this.disposed) throw error;
    } finally {
      this.releaseHistory(connection);
    }
    return this.queryHistory(plan, sandboxTmpRoot, read, false);
  }

  async dispose() {
    this.disposed = true;
    if (this.history) await this.stopHistory(this.history);
    await this.historyQueue.run(async () => { this.history = undefined; });
  }

  async listNativeSessions(options: HarnessListNativeSessionsOptions): Promise<HarnessNativeSessionSummary[]> {
    const cwd = resolve(options.cwd ?? homedir());
    const plan = await this.prepareLaunch({ ...options, cwd, action: "new" });
    return this.queryHistory(plan, options.environment?.env?.HIKOO_SANDBOX_TMP_ROOT, async client => {
      const res = asRecord(await client.call("session/list", {
        ...(options.cwd ? { workspace: { workspacePath: cwd, workspaceKey: cwd } } : {}),
        ...(options.limit ? { limit: options.limit } : {}),
      }));
      const rows = Array.isArray(res?.sessions) ? res.sessions : [];
      const rollout = await realpath(join(plan.env.ZCODE_STORAGE_DIR, "cli", "rollout")).catch(() => undefined);
      const sessions = await Promise.all(rows.map(async (row): Promise<HarnessNativeSessionSummary | undefined> => {
        const rec = asRecord(row);
        const id = asString(rec?.sessionId) ?? asString(rec?.id);
        if (!id) return;
        let sessionId: string;
        try { sessionId = checkNativeSessionId(id); } catch { return; }
        const time = asRecord(rec?.time);
        const protocolUpdate = dateTime(time?.updated ?? rec?.updatedAt);
        const file = rollout && join(rollout, `model-io-${sessionId}.jsonl`);
        const info = file ? await realpath(file).then(path => path === file ? stat(file) : undefined).catch(() => undefined) : undefined;
        const fileUpdate = info?.isFile() ? info.mtime.toISOString() : undefined;
        const updatedAt = protocolUpdate && (!fileUpdate || protocolUpdate > fileUpdate) ? protocolUpdate : fileUpdate;
        const createdAt = dateTime(time?.created ?? rec?.createdAt) ?? (info?.isFile() ? info.birthtime.toISOString() : undefined);
        return {
          targetId: ZCODE_TARGET_ID,
          nativeSessionId: sessionId,
          title: asString(rec?.title) ?? undefined,
          cwd: asString(asRecord(rec?.workspace)?.workspacePath) ?? asString(rec?.directory) ?? undefined,
          ...(createdAt && { createdAt }), ...(updatedAt && { updatedAt }),
        };
      }));
      return sessions.filter(row => row !== undefined);
    });
  }

  async readHistory(options: HarnessReadHistoryOptions) {
    const cwd = resolve(options.cwd ?? homedir());
    const plan = await this.prepareLaunch({ ...options, cwd, action: "resume" });
    return this.queryHistory(plan, options.environment?.env?.HIKOO_SANDBOX_TMP_ROOT, async client => {
      await client.call("session/resume", {
        sessionId: options.nativeSessionId,
        workspace: { workspacePath: cwd, workspaceKey: cwd },
      });
      const res = asRecord(await client.call("session/messages", {
        sessionId: options.nativeSessionId,
        ...(options.limit ? { limit: options.limit } : {}),
      }));
      return pageHistory(mapZcodeMessages(Array.isArray(res?.messages) ? res.messages : []), options);
    });
  }
}

export function createZcodeAdapter(): ZcodeAdapter {
  return new ZcodeAdapter();
}

function zcodePermissionMode(options: HarnessSessionOptions) {
  const mode = effectiveSessionPermissionMode(options);
  return { inherit: undefined, "read-only": "plan", edits: undefined, "full-access": "yolo" }[mode];
}

export const zcodeAdapterPlugin: PluginModule = {
  manifest: {
    manifestVersion: PLUGIN_MANIFEST_VERSION,
    protocolMajor: PLUGIN_PROTOCOL_MAJOR,
    id: "vortex.adapter.zcode",
    name: "ZCode Adapter",
    version: createRequire(import.meta.url)("../plugin.json").version,
    description: "Harness adapter plugin for ZCode CLI and ZCode Desktop bundled app-server.",
    kind: "harness-adapter",
    capabilities: [
      {
        name: HARNESS_ADAPTER_CAPABILITY,
        version: 1,
        methods: [...adapterMethods, "adapter.tui.prepare", "adapter.tui.cleanup", "adapter.models.list", "adapter.usage.read", "adapter.session.fileSize", "adapter.session.command"],
      },
    ],
  },
  activate(context) {
    const adapter = createZcodeAdapter();
    const instance = serveHarnessAdapter(adapter, context);
    return { ...instance, async dispose() {
      try { await adapter.dispose(); }
      finally { await instance.dispose?.(); }
    } };
  },
};

export default zcodeAdapterPlugin;
