import { mcpStdioWithWorkdir, prepareTuiMcpProfile } from "@hikoo-ext/cli-tui-core";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  HARNESS_ADAPTER_CAPABILITY,
  HOST_MCP_BY_SCOPE,
  PLUGIN_MANIFEST_VERSION,
  PLUGIN_PROTOCOL_MAJOR,
  failedPrecondition,
  isSecretRef,
  unavailable,
  type HarnessAdapter,
  type HarnessCapabilities,
  type HarnessEnvironmentSpec,
  type HarnessHistoryOptions,
  type HarnessHistoryResult,
  type HarnessInstallation,
  type HarnessLaunchPlan,
  type HarnessLocationOptions,
  type HarnessLoginStatus,
  type HarnessMcpServer,
  type HarnessMessage,
  type HarnessReadHistoryOptions,
  type HarnessSendOptions,
  type HarnessSession,
  type HarnessSessionOptions,
  type HarnessTuiPrepareOptions,
  type HarnessSessionStatus,
  type HarnessTurnEvent,
  type HarnessTurnResult,
  type PluginModule,
} from "@hikoo-core/ai-law-contracts";
import { buildIsolatedEnv, ensureDir, findPathExecutables, prepareSpawn, runProcess, writeJsonAtomic } from "@hikoo-core/ai-tide-core";
import {
  probeCliVersion,
  unwrapWorkspaceSandboxPlan,
  adapterMethods,
  checkNativeSessionId,
  commonCliExtraDirs,
  composeTuiCleanups,
  createTuiTempDir,
  discoverStandardNativeAssets,
  effectiveSessionPermissionMode,
  mountHarnessSkills,
  pageHistory,
  serveHarnessAdapter,
  prepareStandardCliTuiLaunch,
} from "@hikoo-core/ai-tide-core/adapter";
import { AmpAuthController, inspectAmpDataDir } from "./auth.js";

export const AMP_CLI_TARGET_ID = "amp-cli" as const;

const DISPLAY_NAME = "Amp CLI";
const BINARIES = ["amp"];
const CLI_VERSION_RANGE = ">=0.0.1";

const CAPABILITIES: HarnessCapabilities = Object.freeze<HarnessCapabilities>({
  permissionModes: ["read-only"],
  openTui: true,
  tuiResume: true,
  releaseTier: "beta",
  detect: true,
  launch: true,
  workspaceSandboxLaunch: true,
  resume: true,
  interrupt: true,
  history: true,
  mcp: true,
  skills: true,
  skillInjection: "native-directory",
  modelOverride: false,
  isolatedProfile: true,
  identityLogin: true,
  subscriptionOAuth: false,
  steer: false,
  supportedModelProtocols: [],
});

export function parseAmpVersion(output: string): string | null {
  if (/\b(?:codex(?:-cli)?|claude|opencode|codebuddy|qwen|trae|kimi|zcode|gemini|copilot)\b/i.test(output)) {
    return null;
  }
  const match = /\bv?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/.exec(output);
  return match?.[1] ?? null;
}

export function isSupportedAmpHelp(helpOutput: string): boolean {
  return /\bamp\b/i.test(helpOutput) && /(?:^|\s)(?:--execute|-x|--stream-json)(?:\s|,|$)/m.test(helpOutput);
}

function nativeAmpConfigDir(): string {
  const xdg = process.env.XDG_CONFIG_HOME?.trim();
  return xdg ? join(resolve(xdg), "amp") : join(homedir(), ".config", "amp");
}

function nativeAmpDataRoot(): string {
  const xdg = process.env.XDG_DATA_HOME?.trim();
  return xdg ? resolve(xdg) : join(homedir(), ".local", "share");
}

function ampEnv(environment?: HarnessEnvironmentSpec): Record<string, string> {
  const home = resolve(environment?.homeDir ?? environment?.env?.HOME ?? homedir());
  const xdgConfig = resolve(
    environment?.env?.XDG_CONFIG_HOME ||
    environment?.configDir ||
    (home === homedir() ? join(homedir(), ".config") : join(home, ".config")),
  );
  const xdgData = resolve(
    environment?.env?.XDG_DATA_HOME ||
    environment?.dataDir ||
    (home === homedir() ? nativeAmpDataRoot() : join(home, ".local", "share")),
  );
  return buildIsolatedEnv(process.env, {
    ...environment?.env,
    HOME: home,
    XDG_CONFIG_HOME: xdgConfig,
    XDG_DATA_HOME: xdgData,
    TMPDIR: environment?.env?.TMPDIR ?? environment?.tempDir,
  });
}

function buildAmpMcpConfigJson(servers?: HarnessMcpServer[]): string | undefined {
  if (!servers?.length) return undefined;
  const map: Record<string, unknown> = {};
  for (const server of servers) {
    if (!server.name?.trim()) continue;
    if (server.transport === "stdio") {
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(server.env ?? {})) {
        if (isSecretRef(v)) throw failedPrecondition(`Unresolved SecretRef on MCP server "${server.name}".`);
        env[k] = v;
      }
      map[server.name] = {
        command: server.command,
        args: server.args ?? [],
        ...(Object.keys(env).length ? { env } : {}),
      };
    } else {
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(server.headers ?? {})) {
        if (isSecretRef(v)) throw failedPrecondition(`Unresolved SecretRef on MCP server "${server.name}".`);
        headers[k] = v;
      }
      map[server.name] = {
        url: server.url,
        ...(Object.keys(headers).length ? { headers } : {}),
      };
    }
  }
  return Object.keys(map).length ? JSON.stringify(map) : undefined;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

const projectPath = (path: string) => realpath(path).catch(() => resolve(path));

async function readAmpThread(dir: string, id: string, cwd?: string): Promise<HarnessMessage[]> {
  if (!id.startsWith("T-") || id.length === 2) return [];
  try { checkNativeSessionId(id); } catch { return []; }
  const path = join(dir, id + ".json");
  try {
    if (!(await lstat(path)).isFile()) return [];
    const thread = JSON.parse(await readFile(path, "utf8"));
    if (thread?.id !== id || !Array.isArray(thread.messages)) return [];
    if (cwd) {
      const trees = thread.env?.initial?.trees;
      if (!Array.isArray(trees)) return [];
      let matched = false;
      for (const tree of trees) {
        if (typeof tree?.uri !== "string") continue;
        try {
          if (await projectPath(fileURLToPath(tree.uri)) === cwd) { matched = true; break; }
        } catch { continue; }
      }
      if (!matched) return [];
    }
    const messages: HarnessMessage[] = [];
    for (const [index, row] of thread.messages.entries()) {
      if ((row?.role !== "user" && row?.role !== "assistant") || !Array.isArray(row.content)) continue;
      const parts: HarnessMessage["parts"] = [];
      for (const block of row.content) {
        if (block?.type === "text" && typeof block.text === "string" && block.text.trim()) parts.push({ type: "text", text: block.text });
      }
      if (parts.length) messages.push({ id: id + ":" + (row.messageId ?? index), role: row.role, parts });
    }
    return messages;
  } catch (error) {
    // A thread may still be flushing when a terminal activity event fires.
    if (error instanceof SyntaxError || error instanceof TypeError || (error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

async function ampThreadProbe(dir: string, cwd: string) {
  const names = () => readdir(dir).catch(error => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const previous = new Set(await names());
  const project = await projectPath(cwd);
  return async () => {
    let match: string | undefined;
    for (const name of await names()) {
      if (previous.has(name) || !name.endsWith(".json")) continue;
      const id = name.slice(0, -5);
      if (!(await readAmpThread(dir, id, project)).length) continue;
      if (match) return undefined;
      match = id;
    }
    return match;
  };
}

async function prepareAmpReadOnlySettings(options: HarnessSessionOptions, tempRoot = options.environment?.tempDir) {
  if (effectiveSessionPermissionMode(options) !== "read-only") return undefined;
  const { dir, cleanup } = await createTuiTempDir(tempRoot ? await ensureDir(tempRoot) : undefined);
  const file = join(dir, "settings.json");
  const hostTools = Object.values(HOST_MCP_BY_SCOPE)
    .filter(name => options.mcpServers?.some(server => server.name === name))
    .map(name => `mcp__${name}__*`);
  try {
    await writeJsonAtomic(file, {
      "amp.dangerouslyAllowAll": false,
      "amp.permissions": [
        ...["Read", "grep", "glob", ...hostTools].map(tool => ({ tool, action: "allow" })),
        { tool: "*", action: "reject" },
      ],
    }, { mode: 0o600 });
    return { args: ["--settings-file", file], cleanup };
  } catch (error) {
    await cleanup().catch(() => undefined);
    throw error;
  }
}

class AmpStreamSession implements HarnessSession {
  readonly id = randomUUID();
  readonly targetId = AMP_CLI_TARGET_ID;
  nativeSessionId: string | null;
  private readonly listeners = new Set<(event: HarnessTurnEvent) => void>();
  private readonly nativeListeners = new Set<(nativeSessionId: string) => void>();
  private readonly messages: HarnessMessage[] = [];
  private transcriptBytes = 0;
  private activeChild?: ChildProcessWithoutNullStreams;
  private running = false;
  private interruptRequested = false;
  private closed = false;

  constructor(
    private readonly plan: HarnessLaunchPlan,
    private readonly systemPrompt: string | undefined,
    private readonly mcpConfigJson: string | undefined,
    initialSessionId: string | undefined,
    private readonly cleanup: () => Promise<void>,
    private readonly permissionArgs: readonly string[],
  ) {
    this.nativeSessionId = initialSessionId?.trim() || null;
    if (this.nativeSessionId) {
      queueMicrotask(() => {
        for (const listener of this.nativeListeners) listener(this.nativeSessionId!);
      });
    }
  }

  async status(): Promise<HarnessSessionStatus> {
    return {
      state: this.closed ? "exited" : this.running ? "running" : "idle",
      nativeSessionId: this.nativeSessionId,
    };
  }

  async send(text: string, options: HarnessSendOptions = {}): Promise<HarnessTurnResult> {
    const trimmed = text.trim();
    if (!trimmed) throw failedPrecondition("Message text must not be empty.");
    if (this.closed) throw unavailable("Amp CLI session is closed.");
    if (this.running) throw failedPrecondition("Amp CLI session already has an active turn.");

    const messageId = options.messageId ?? randomUUID();
    const promptText = !this.nativeSessionId && this.systemPrompt?.trim()
      ? `${this.systemPrompt.trim()}\n\n${trimmed}`
      : trimmed;

    const args: string[] = this.nativeSessionId
      ? ["threads", "continue", this.nativeSessionId, "--execute", promptText, "--stream-json", "--stream-json-thinking"]
      : ["--execute", promptText, "--stream-json", "--stream-json-thinking"];
    args.push(...this.permissionArgs);
    if (this.mcpConfigJson) {
      args.push("--mcp-config", this.mcpConfigJson);
    }

    this.running = true;
    this.interruptRequested = false;
    this.emit({ type: "turn-started", messageId });
    this.messages.push({ id: `${messageId}:user`, role: "user", createdAt: new Date().toISOString(), parts: [{ type: "text", text: trimmed }] });
    this.transcriptBytes += Buffer.byteLength(trimmed);

    const textParts: string[] = [];
    let finalResultText: string | undefined;
    let errorMessage: string | undefined;

    try {
      const plan = unwrapWorkspaceSandboxPlan({ ...this.plan, args });
      const launch = await prepareSpawn(plan.command, plan.args, plan);
      // An interrupt can arrive while the Windows entry is being resolved, before there is a child to kill.
      const interrupted = this.closed || this.interruptRequested || options.signal?.aborted;
      if (interrupted) errorMessage = "Amp CLI turn interrupted.";
      const exitCode = interrupted ? null : await new Promise<number | null>((resolveExit, rejectExit) => {
        const child = spawn(launch.command, launch.args, {
          cwd: plan.cwd,
          env: launch.env,
          windowsVerbatimArguments: launch.windowsVerbatimArguments,
          stdio: ["pipe", "pipe", "pipe"],
        });
        this.activeChild = child;
        child.stdin.end();

        let buf = "";
        let stderr = "";
        const handleLine = (line: string) => {
          const clean = line.trim();
          if (!clean) return;
          let parsed: unknown;
          try {
            parsed = JSON.parse(clean);
          } catch {
            textParts.push(clean);
            this.emit({ type: "text-delta", messageId, delta: clean });
            return;
          }
          const ev = asRecord(parsed);
          if (!ev) return;
          const sid = typeof ev.session_id === "string" && ev.session_id.trim()
            ? ev.session_id.trim()
            : typeof ev.thread_id === "string" && ev.thread_id.trim()
              ? ev.thread_id.trim()
              : undefined;
          if (sid && sid !== this.nativeSessionId) {
            this.nativeSessionId = sid;
            for (const listener of this.nativeListeners) listener(sid);
          }
          if (ev.type === "assistant") {
            const msg = asRecord(ev.message);
            const blocks = Array.isArray(msg?.content) ? msg.content : [];
            for (const rawBlock of blocks) {
              const block = asRecord(rawBlock);
              if (!block) continue;
              if (block.type === "text" && typeof block.text === "string" && block.text) {
                textParts.push(block.text);
                this.emit({ type: "text-delta", messageId, delta: block.text });
              } else if (block.type === "thinking" && typeof block.thinking === "string" && block.thinking) {
                this.emit({ type: "reasoning-delta", messageId, delta: block.thinking });
              } else if (block.type === "tool_use" && typeof block.name === "string") {
                this.emit({
                  type: "tool-update",
                  messageId,
                  callId: typeof block.id === "string" ? block.id : undefined,
                  name: block.name,
                  status: "running",
                  input: block.input !== undefined ? JSON.stringify(block.input) : undefined,
                });
              }
            }
          } else if (ev.type === "result") {
            if (ev.is_error === true || ev.subtype === "error") {
              errorMessage = typeof ev.error === "string" ? ev.error : typeof ev.result === "string" ? ev.result : "Amp turn failed.";
            } else if (typeof ev.result === "string" && ev.result) {
              finalResultText = ev.result;
            }
          }
        };

        child.stdout.on("data", (chunk: Buffer) => {
          buf += chunk.toString("utf8");
          let idx = buf.indexOf("\n");
          while (idx >= 0) {
            handleLine(buf.slice(0, idx));
            buf = buf.slice(idx + 1);
            idx = buf.indexOf("\n");
          }
        });
        child.stderr.on("data", (chunk: Buffer) => {
          stderr = (stderr + chunk.toString("utf8")).slice(-8192);
        });
        const onAbort = () => {
          child.kill("SIGTERM");
        };
        options.signal?.addEventListener("abort", onAbort, { once: true });
        child.on("error", (err) => {
          options.signal?.removeEventListener("abort", onAbort);
          rejectExit(err);
        });
        child.on("close", (code) => {
          options.signal?.removeEventListener("abort", onAbort);
          if (buf.trim()) handleLine(buf);
          if (code !== 0 && !errorMessage) {
            errorMessage = stderr.trim() || `Amp CLI exited with code ${code ?? "signal"}.`;
          }
          resolveExit(code);
        });
      });

      const finalText = textParts.length ? textParts.join("") : (finalResultText ?? "");
      if (errorMessage || (exitCode !== 0 && !finalText)) {
        const err = errorMessage ?? "Amp CLI execution failed.";
        this.emit({ type: "turn-failed", messageId, error: err });
        return {
          messageId,
          nativeSessionId: this.nativeSessionId ?? this.id,
          accepted: true,
          complete: false,
          error: err,
        };
      }
      if (!textParts.length && finalText) {
        this.emit({ type: "text-delta", messageId, delta: finalText });
      }
      const assistantMessage: HarnessMessage = {
        id: `${messageId}:assistant`,
        role: "assistant",
        createdAt: new Date().toISOString(),
        parts: [{ type: "text", text: finalText }],
      };
      this.messages.push(assistantMessage);
      this.transcriptBytes += Buffer.byteLength(finalText);
      const result: HarnessTurnResult = {
        messageId,
        nativeSessionId: this.nativeSessionId ?? this.id,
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
    this.interruptRequested = true;
    this.activeChild?.kill("SIGTERM");
  }

  async fileSize(): Promise<number | null> {
    return this.closed ? null : this.transcriptBytes;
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
    if (this.nativeSessionId) listener(this.nativeSessionId);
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
    await this.cleanup();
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

export class AmpCliAdapter implements HarnessAdapter {
  readonly cliVersionRange = CLI_VERSION_RANGE;
  readonly targetId = AMP_CLI_TARGET_ID;
  readonly displayName = DISPLAY_NAME;
  readonly kind = "cli" as const;
  readonly capabilities = CAPABILITIES;
  readonly loginSharing = "relogin" as const;

  private readonly auth = new AmpAuthController(
    AMP_CLI_TARGET_ID,
    nativeAmpDataRoot,
    (environment) => ampEnv(environment),
  );

  authStart = (options: Parameters<AmpAuthController["start"]>[0]) => this.auth.start(options);
  authCancel = (options: Parameters<AmpAuthController["cancel"]>[0]) => this.auth.cancel(options);
  authLogout = (options: Parameters<AmpAuthController["logout"]>[0]) => this.auth.logout(options);
  onAuthEvent = (listener: Parameters<AmpAuthController["onEvent"]>[0]) => this.auth.onEvent(listener);

  discoverNativeAssets() {
    const configDir = nativeAmpConfigDir();
    return discoverStandardNativeAssets({
      skillDirs: [join(configDir, "skills"), join(homedir(), ".agents", "skills")],
      mcpFiles: [{ path: join(configDir, "settings.json"), keys: ["amp.mcpServers", "mcpServers"] }],
    });
  }

  async resolveLocation({ harnessDir, identityProfileDir, isolatedConfig }: HarnessLocationOptions) {
    const profile = identityProfileDir ?? (isolatedConfig ? harnessDir : undefined);
    const isolated = profile !== undefined;
    const base = resolve(profile ?? nativeAmpConfigDir());
    const xdgConfig = isolated ? join(base, "config") : resolve(nativeAmpConfigDir(), "..");
    const xdgData = isolated ? join(base, "data") : nativeAmpDataRoot();
    const tempDir = isolated ? join(base, "tmp") : undefined;
    return {
      nativeDir: nativeAmpConfigDir(),
      environment: {
        homeDir: homedir(),
        configDir: isolated ? xdgConfig : nativeAmpConfigDir(),
        dataDir: xdgData,
        ...(tempDir ? { tempDir } : {}),
        env: {
          HOME: homedir(),
          XDG_CONFIG_HOME: xdgConfig,
          XDG_DATA_HOME: xdgData,
          ...(tempDir ? { TMPDIR: tempDir } : {}),
        },
      },
    };
  }

  async shareLogin(): Promise<void> {}

  async loginStatus({ environment }: { installation?: HarnessInstallation; environment?: HarnessEnvironmentSpec } = {}): Promise<HarnessLoginStatus> {
    if (environment?.env?.AMP_API_KEY?.trim()) return { state: "logged-in" };
    const dataDir = environment?.env?.XDG_DATA_HOME ?? environment?.dataDir;
    if (!dataDir) return { state: "unknown" };
    const inspected = await inspectAmpDataDir(dataDir);
    if (inspected.loggedIn) {
      return { state: "logged-in", ...(inspected.accountLabel ? { accountLabel: inspected.accountLabel } : {}) };
    }
    return { state: "logged-out" };
  }

  async discover(): Promise<HarnessInstallation[]> {
    const executables = await findPathExecutables(BINARIES, { extraDirs: commonCliExtraDirs() });
    return Promise.all(executables.map((entryPath) => this.probe(entryPath)));
  }

  async probe(entryPath: string): Promise<HarnessInstallation> {
    const target = resolve(entryPath);
    const base = { targetId: this.targetId, displayName: this.displayName, kind: this.kind, entryPath: target };
    const probe = await probeCliVersion(target, parseAmpVersion);
    const { version } = probe;
    if (!version) return { ...base, ...(probe.available && { configDir: nativeAmpConfigDir() }), ...probe };
    const help = await runProcess(target, ["--help"], { timeoutMs: 5_000 });
    const helpText = `${help.stdout}\n${help.stderr}`;
    if (help.timedOut) {
      return { ...base, configDir: nativeAmpConfigDir(), version, available: false, reason: "HELP_PROBE_TIMEOUT" };
    }
    if (help.code !== 0 || !isSupportedAmpHelp(helpText)) {
      return {
        ...base,
        configDir: nativeAmpConfigDir(),
        version,
        available: false,
        reason: "Executable is not a supported Amp CLI with --execute/--stream-json support.",
      };
    }
    return { ...base, configDir: nativeAmpConfigDir(), version, available: true };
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
    const env = ampEnv(options.environment);
    return {
      command: resolve(options.entryPath),
      args: ["--execute", "--stream-json", "--stream-json-thinking"],
      cwd: resolve(options.cwd),
      env,
    };
  }

  async prepareTuiLaunch(prepareOptions: HarnessTuiPrepareOptions) {
    const { options, sandboxTempRoot } = prepareOptions;
    const env = ampEnv(options.environment);
    const args = options.nativeSessionId ? ["threads", "continue", options.nativeSessionId] : [];
    const discoverNativeSession = prepareOptions.discoverNativeSession && options.action === "new" && !options.nativeSessionId
      ? await ampThreadProbe(join(env.XDG_DATA_HOME, "amp", "threads"), options.cwd) : undefined;
    const readOnly = await prepareAmpReadOnlySettings(options, sandboxTempRoot ?? options.environment?.tempDir);
    if (readOnly) {
      const mcp = buildAmpMcpConfigJson(options.mcpServers);
      args.push(...readOnly.args);
      if (mcp) args.push("--mcp-config", mcp);
    }
    const cleanup = readOnly?.cleanup ?? await prepareTuiMcpProfile(prepareOptions, join(env.XDG_CONFIG_HOME, "amp", "settings.json"),
      "amp.mcpServers", options.environment?.env?.XDG_CONFIG_HOME,
      servers => Object.fromEntries(Object.entries(servers).map(([name, server]) => {
        if (server.type !== "stdio") return [name, { url: server.url, headers: server.headers }];
        const { command, args, env } = mcpStdioWithWorkdir(server, options.cwd);
        return [name, { command, args, env }];
      })));
    const launch = await prepareStandardCliTuiLaunch({ prepareOptions, env, args, skillMountDir: join(env.XDG_CONFIG_HOME, "amp", "skills"),
      cleanups: cleanup ? [cleanup] : [] });
    return { ...launch, discoverNativeSession };
  }

  async readHistory(options: HarnessReadHistoryOptions) {
    const dir = join(ampEnv(options.environment).XDG_DATA_HOME, "amp", "threads");
    return pageHistory(await readAmpThread(dir, options.nativeSessionId), options);
  }

  async openSession(options: HarnessSessionOptions): Promise<HarnessSession> {
    const plan = await this.prepareLaunch(options);
    const mcpConfigJson = buildAmpMcpConfigJson(options.mcpServers);
    const readOnly = await prepareAmpReadOnlySettings(options);
    try {
      const unmountSkills = await mountHarnessSkills(join(plan.env.XDG_CONFIG_HOME, "amp", "skills"), options.skills);
      const cleanup = readOnly ? composeTuiCleanups([unmountSkills, readOnly.cleanup])! : unmountSkills;
      return new AmpStreamSession(plan, options.systemPrompt, mcpConfigJson,
        options.action === "resume" ? options.nativeSessionId : undefined, cleanup, readOnly?.args ?? []);
    } catch (error) {
      await readOnly?.cleanup().catch(() => undefined);
      throw error;
    }
  }
}

export function createAmpCliAdapter(): AmpCliAdapter {
  return new AmpCliAdapter();
}

export const ampCliAdapterPlugin: PluginModule = {
  manifest: {
    manifestVersion: PLUGIN_MANIFEST_VERSION,
    protocolMajor: PLUGIN_PROTOCOL_MAJOR,
    id: "vortex.adapter.amp-cli",
    name: "Amp CLI Adapter",
    version: createRequire(import.meta.url)("../plugin.json").version,
    description: "Harness adapter plugin for Sourcegraph Amp CLI (amp) via native --execute --stream-json and threads continue.",
    kind: "harness-adapter",
    capabilities: [{ name: HARNESS_ADAPTER_CAPABILITY, version: 1, methods: [...adapterMethods, "adapter.tui.prepare", "adapter.tui.cleanup", "adapter.session.fileSize"] }],
  },
  activate(context) {
    return serveHarnessAdapter(createAmpCliAdapter(), context);
  },
};

export default ampCliAdapterPlugin;
