import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  chmod,
  lstat,
  mkdtemp,
  readFile,
  rename,
  rm,
  stat,
  symlink,
} from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { failedPrecondition, isVortexError, timeoutError, unavailable, type ExecutionPermissionMode, type HostMcpCatalog, type HostMcpSyncResult } from "@hikoo-core/ai-law-contracts";
import { JsonRpcPeer, LineTransport, SerialQueue, ensureDir, redactLogText, writeJsonAtomic } from "@hikoo-core/ai-tide-core";
import { asRecord, HOST_MCP_NAMES, type HostMcpName, type StdioMcpProxy } from "./mcp-proxy.js";
import { ANTIGRAVITY_TARGET_ID } from "./location.js";
import { adapterVersion } from "./adapter-version.js";
import { QUOTA_ERROR_TEXT_LIMIT } from "./quota.js";
import {
  desktopDeliveryTimeout, desktopDeliveryUnconfirmed, desktopDisconnected, desktopNotConnected, desktopNotSubmitted,
  desktopRefused, desktopRequestFailed, desktopTimeout,
} from "./desktop-errors.js";

const SIDECAR_ID = "hikoo-antigravity-bridge";
const APPROVAL_HOOK_ID = "hikoo-approval-guard";
const MANAGED_CLOSE_TIMEOUT_MS = 180_000;
const MANAGED_CLOSE_POLL_MS = 1_000;
const LIST_CHANGED = JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed" }) + "\n";
const bridgeMessages = new Set([
  desktopDeliveryTimeout, desktopDeliveryUnconfirmed, desktopDisconnected, desktopNotConnected, desktopNotSubmitted,
  desktopRefused, desktopRequestFailed, desktopTimeout,
]);
type SyncResult = HostMcpSyncResult & { connectedAdapterVersion?: string };

const READ_TOOLS = new Set([
  "read_file", "view_file", "view_file_outline", "view_content_chunk", "list_dir", "list_directory", "grep_search",
  "find_by_name", "search_web", "read_url_content", "list_resources", "read_resource",
]);
const EDIT_TOOLS = new Set(["write_file", "edit_file", "write_to_file", "replace_file_content", "multi_replace_file_content", "apply_patch"]);

function evaluateManagedHookDecision(permissionMode: ExecutionPermissionMode, toolName: string, mountedMcp: boolean) {
  if (toolName === "ask_question" || toolName === "AskUserQuestion") {
    return { decision: "deny", reason: "当前会话由 Hikoo 托管，用户看不到原生客户端的交互式弹窗。请改用纯文本回复或已挂载的 ask_user 工具。" };
  }
  if (permissionMode === "inherit") return {};
  if (permissionMode === "full-access" || READ_TOOLS.has(toolName) || mountedMcp ||
      (permissionMode === "edits" && EDIT_TOOLS.has(toolName))) return { decision: "allow" };
  return { decision: "deny", reason: permissionMode === "read-only"
    ? "当前 Hikoo 会话为只读模式，仅允许读取和 Hikoo MCP 工具。若需要修改文件或执行命令，请在对话中说明阻塞原因。"
    : "当前 Hikoo 会话为编辑模式，仅允许文件读写和 Hikoo MCP 工具。若需要执行命令，请在对话中说明阻塞原因。" };
}

function quoteHookArgument(value: string): string {
  return process.platform === "win32" ? `"${value}"` : `'${value.replaceAll("'", "'\\''")}'`;
}

function isHikooApprovalHook(entry: unknown, hookScript: string, socketPath: string, currentCommand: string): boolean {
  const preToolUse = asRecord(entry)?.PreToolUse;
  const handlers = Array.isArray(preToolUse) && preToolUse.length === 1 ? asRecord(preToolUse[0])?.hooks : undefined;
  const command = Array.isArray(handlers) && handlers.length === 1 ? asRecord(handlers[0])?.command : undefined;
  if (typeof command !== "string") return false;
  if (command === currentCommand) return true;

  // Match the command shape emitted by earlier Hikoo installs, including quoted paths.
  const invocation = command.trim().replace(/^(?:\/usr\/bin\/env )?ELECTRON_RUN_AS_NODE=1 /u, "").replaceAll("'\\''", "\0");
  const args = invocation.match(/'[^']*'|"[^"]*"|[^\s'";&|<>]+/gu);
  if (args?.length !== 3 || args.join(" ") !== invocation) return false;
  const [runner, script, socket] = args.map(word => word.replace(/^(['"])(.*)\1$/u, "$2").replaceAll("\0", "'"));
  const nodeRunner = [basename(process.execPath), "node", "node.exe", "Electron", "Hikoo"].includes(basename(runner));
  return nodeRunner && (script === hookScript || basename(script) === "hook-bridge.js") &&
    (socket === socketPath || /(?:^|[/\\])(?:hikoo-ag-[0-9a-f]{12}[/\\]h\.sock|antigravity-hook\.sock)$/u.test(socket));
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

async function readOptionalJsonObject(filePath: string): Promise<Record<string, unknown>> {
  const raw = await readFile(filePath, "utf8").catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return "";
    throw err;
  });
  if (!raw.trim()) return {};
  return asRecord(JSON.parse(raw)) ?? {};
}

interface HostMcpChannel {
  readonly name: HostMcpName;
  readonly socketPath: string;
  readonly toolsCachePath: string;
  server?: Server;
  readonly clients: Set<Socket>;
  readonly routes: Map<string, StdioMcpProxy>;
  readonly proxies: Set<StdioMcpProxy>;
  cachedTools: unknown[];
  cacheMetadata?: Record<string, unknown>;
  authoritative?: boolean;
}

export class AntigravityBridgeHost {
  readonly bridgeSocketPath: string;
  readonly hookSocketPath: string;
  private readonly socketDir: string;
  private bindDir?: string;
  private bridgeServer?: Server;
  private hookServer?: Server;
  private readonly hookClients = new Set<Socket>();
  private readonly managedSessions = new Map<string, {
    permissionMode: ExecutionPermissionMode; owner: string; mcpProxy?: StdioMcpProxy; pendingSends: number;
  }>();
  private bridgePeer?: JsonRpcPeer;
  private bridgeSocket?: Socket;
  private sidecar?: { socket: Socket; version?: string; userInput: boolean };
  private upgradedSetup = false;
  private readonly mcpChannels = new Map<HostMcpName, HostMcpChannel>();
  private readonly cacheWriter = new SerialQueue();
  private readonly listeners = new Set<(result: SyncResult) => void>();
  private started?: Promise<void>;

  constructor(private readonly runtimeDir: string) {
    const socketDirName = `hikoo-ag-${createHash("sha256").update(`sockets:${runtimeDir}`).digest("hex").slice(0, 12)}`;
    const preferredDir = join(runtimeDir, socketDirName);
    const useShort =
      process.platform !== "win32" && Buffer.byteLength(join(preferredDir, "m.sock")) > 96;
    this.socketDir = useShort ? join(tmpdir(), socketDirName) : preferredDir;
    this.bridgeSocketPath = join(this.socketDir, "b.sock");
    this.hookSocketPath = join(this.socketDir, "h.sock");
    const locations = {
      "hikoo-group-chat": ["m.sock", "antigravity-mcp-tools.json"],
      "hikoo-secretary": ["s.sock", "antigravity-secretary-mcp-tools.json"],
      "hikoo-relay": ["r.sock", "antigravity-relay-mcp-tools.json"],
    };
    for (const name of HOST_MCP_NAMES) {
      const [socket, cache] = locations[name];
      this.mcpChannels.set(name, {
        name,
        socketPath: join(this.socketDir, socket),
        toolsCachePath: join(runtimeDir, cache),
        clients: new Set(),
        routes: new Map(),
        proxies: new Set(),
        cachedTools: [],
      });
    }
  }

  get mcpSocketPath(): string {
    return this.mcpChannels.get("hikoo-group-chat")!.socketPath;
  }

  mcpSocketPathFor(name: HostMcpName): string {
    return this.mcpChannels.get(name)!.socketPath;
  }

  get connected(): boolean {
    return Boolean(this.bridgePeer && !this.bridgePeer.isClosed);
  }

  get supportsUserInput(): boolean {
    return this.sidecar?.socket === this.bridgeSocket && this.sidecar?.userInput === true;
  }

  registerManagedSession(conversationId: string, permissionMode: ExecutionPermissionMode, owner: string, mcpProxy?: StdioMcpProxy) {
    this.managedSessions.set(conversationId, { permissionMode, owner, mcpProxy, pendingSends: 0 });
  }

  unregisterManagedSession(conversationId: string, owner: string) {
    if (this.managedSessions.get(conversationId)?.owner === owner) this.managedSessions.delete(conversationId);
  }

  async releaseManagedSessionWhenIdle(conversationId: string, owner: string): Promise<void> {
    const session = this.managedSessions.get(conversationId);
    if (session?.owner !== owner) return;
    const deadline = Date.now() + MANAGED_CLOSE_TIMEOUT_MS;
    while (this.managedSessions.get(conversationId) === session && Date.now() < deadline) {
      // An idle snapshot taken before a pending send arrives says nothing about that turn.
      if (session.pendingSends === 0 && this.connected) {
        const status = await this.callBridge<{ state?: { runState?: string } } | null>(
          "conversation.get", { conversationId }, Math.min(MANAGED_CLOSE_POLL_MS, deadline - Date.now()),
        ).catch(() => undefined);
        if (status?.state?.runState === "RUN_STATE_IDLE") break;
      }
      await delay(Math.min(MANAGED_CLOSE_POLL_MS, Math.max(0, deadline - Date.now())), undefined, { ref: false });
    }
    this.unregisterManagedSession(conversationId, owner);
  }

  private hookDecision(value: unknown) {
    const request = asRecord(value);
    const toolCall = asRecord(request?.toolCall);
    if (request?.hookEventName !== "PreToolUse" || !nonEmptyString(request.conversationId) || !nonEmptyString(toolCall?.name)) return {};
    const { conversationId } = request;
    const { name } = toolCall;
    const managed = this.managedSessions.get(conversationId);
    if (!managed) return {};

    const channel = managed.mcpProxy && this.mcpChannels.get(managed.mcpProxy.serverName);
    const mounted = channel !== undefined && channel.routes.get(conversationId) === managed.mcpProxy;
    if (name === "call_mcp_tool") {
      const args = asRecord(toolCall.args);
      if (!nonEmptyString(args?.ServerName) || !nonEmptyString(args.ToolName)) {
        return { decision: "deny", reason: "Hikoo 托管会话需要明确的 MCP 服务与工具名称。" };
      }
      return evaluateManagedHookDecision(managed.permissionMode, name, mounted && args.ServerName === channel.name);
    }
    const mountedTool = mounted && [`mcp__${channel.name}__`, `mcp_${channel.name}_`]
      .some(prefix => name.startsWith(prefix) && name.length > prefix.length);
    return evaluateManagedHookDecision(managed.permissionMode, name, mountedTool);
  }

  private acceptHook(socket: Socket) {
    this.hookClients.add(socket);
    socket.once("close", () => this.hookClients.delete(socket));
    socket.once("error", () => socket.destroy());
    socket.setTimeout(1_200, () => socket.destroy());
    socket.setEncoding("utf8");
    let buffer = "";
    const receive = (chunk: string) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline < 0 && buffer.length < 4_096) return;
      socket.off("data", receive);
      let reply = {};
      try {
        if (newline >= 0 && newline < 4_096) reply = this.hookDecision(JSON.parse(buffer.slice(0, newline)));
      } catch { /* Malformed input leaves native permission handling in effect. */ }
      socket.end(JSON.stringify(reply) + "\n");
    };
    socket.on("data", receive);
  }

  get aligned(): boolean {
    return this.connected && this.sidecar?.socket === this.bridgeSocket && this.sidecar?.version === adapterVersion;
  }

  onHostMcpChange(listener: (result: SyncResult) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private syncResult(updatedChannels: HostMcpName[] = []): SyncResult {
    const connectedAdapterVersion = this.sidecar?.version;
    const hostReloadRequired = this.sidecar ? connectedAdapterVersion !== adapterVersion : this.upgradedSetup;
    return {
      targetId: ANTIGRAVITY_TARGET_ID, adapterVersion, updatedChannels, hostReloadRequired,
      ...(connectedAdapterVersion && { connectedAdapterVersion }),
      ...(hostReloadRequired && { reason: "BRIDGE_VERSION_MISMATCH", suggestedAction: "reopen-desktop" }),
      cachedCounts: Object.fromEntries([...this.mcpChannels].map(([name, channel]) => [name, channel.cachedTools.length])),
    };
  }

  syncHostMcp(catalog: HostMcpCatalog): Promise<SyncResult> {
    return this.cacheWriter.run(async () => {
      const updated: HostMcpName[] = [];
      for (const [name, channel] of this.mcpChannels) {
        const source = catalog.channels[name];
        if (!source) continue;
        const metadata = {
          specVersion: "1", providerPluginId: catalog.providerPluginId, providerVersion: catalog.providerVersion,
          adapterVersion, toolsFingerprint: source.fingerprint,
        };
        if (Object.entries(metadata).some(([key, value]) => channel.cacheMetadata?.[key] !== value) ||
            !isDeepStrictEqual(channel.cachedTools, source.tools)) {
          await writeJsonAtomic(channel.toolsCachePath, { ...metadata, updatedAt: new Date().toISOString(), tools: source.tools });
          channel.cachedTools = source.tools;
          channel.cacheMetadata = metadata;
          updated.push(name);
          this.notifyToolsChanged(channel);
        }
        channel.authoritative = true;
      }
      return this.syncResult(updated);
    });
  }

  async start(): Promise<void> {
    return (this.started ??= (async () => {
      const socketParent = await ensureDir(dirname(this.socketDir));
      await ensureDir(this.runtimeDir);
      const bindDir = await mkdtemp(join(socketParent, ".s-"));
      this.bindDir = bindDir;

      const bridgeServer = createServer((socket) => {
        this.bridgeSocket?.destroy();
        this.bridgeSocket = socket;
        const transport = new LineTransport({ input: socket, output: socket, onClose: () => socket.destroy() });
        const peer = new JsonRpcPeer(transport, { defaultTimeoutMs: 30_000 });
        this.bridgePeer = peer;
        peer.onNotification("bridge.hello", ({ adapterVersion: version, userInput }) => {
          if (this.bridgePeer !== peer) return;
          this.sidecar = { socket, version: typeof version === "string" ? version : undefined, userInput: userInput === true };
          const result = this.syncResult();
          for (const listener of this.listeners) listener(result);
        });
        socket.on("error", () => socket.destroy());
        socket.once("close", () => {
          if (this.bridgePeer === peer) {
            this.bridgePeer = undefined;
            this.bridgeSocket = undefined;
          }
        });
      });

      const bridgeBindPath = join(bindDir, basename(this.bridgeSocketPath));
      this.bridgeServer = bridgeServer;
      await once(bridgeServer.listen(bridgeBindPath), "listening");
      await chmod(bridgeBindPath, 0o600);

      const hookBindPath = join(bindDir, basename(this.hookSocketPath));
      this.hookServer = createServer(socket => this.acceptHook(socket));
      await once(this.hookServer.listen(hookBindPath), "listening");
      await chmod(hookBindPath, 0o600);

      for (const channel of this.mcpChannels.values()) {
        const savedTools = await readOptionalJsonObject(channel.toolsCachePath).catch(() => ({} as Record<string, unknown>));
        if (Array.isArray(savedTools.tools)) {
          channel.cachedTools = savedTools.tools;
          channel.cacheMetadata = savedTools;
        }

        const mcpServer = createServer((socket) => {
          channel.clients.add(socket);
          const decoder = new StringDecoder("utf8");
          let buffer = "";
          socket.on("error", () => socket.destroy());
          socket.once("close", () => channel.clients.delete(socket));
          if (channel.cacheMetadata?.toolsFingerprint) socket.write(LIST_CHANGED);
          socket.on("data", (chunk) => {
            buffer += decoder.write(chunk);
            let idx: number;
            while ((idx = buffer.indexOf("\n")) >= 0) {
              const raw = buffer.slice(0, idx).trim();
              buffer = buffer.slice(idx + 1);
              if (!raw) continue;
              void this.handleMcpRequest(channel, raw).then((reply) => {
                if (reply && !socket.destroyed && socket.writable) {
                  socket.write(JSON.stringify(reply) + "\n");
                }
              });
            }
          });
        });

        const bindPath = join(bindDir, basename(channel.socketPath));
        channel.server = mcpServer;
        await once(mcpServer.listen(bindPath), "listening");
        await chmod(bindPath, 0o600);
      }

      // Publish only after every socket is ready. Node unlinks the private bind paths on close.
      const published = await lstat(this.socketDir).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
      if (published && !published.isSymbolicLink()) {
        throw failedPrecondition(`Socket directory path is already in use: ${this.socketDir}`);
      }
      const link = join(bindDir, "publish");
      await symlink(basename(bindDir), link, "dir");
      await rename(link, this.socketDir);
    })().catch(async (error) => {
      await this.closeServers();
      this.started = undefined;
      throw error;
    }));
  }

  private async writeJsonIfChanged(filePath: string, data: Record<string, unknown>, mode: number, preserveMode = false,
    expected?: string | null): Promise<void> {
    const next = JSON.stringify(data, null, 2) + "\n";
    const current = await readFile(filePath, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (expected !== undefined && error.code !== "ENOENT") throw error;
      return null;
    });
    if (current === next || (expected !== undefined && current !== expected)) return;
    await writeJsonAtomic(filePath, data, { mode });
    if (preserveMode && (mode & process.umask()) !== 0) await chmod(filePath, mode);
  }

  private isHikooManagedMcpEntry(entry: unknown, mcpScript: string, channel: HostMcpChannel): boolean {
    const rec = asRecord(entry);
    if (!rec || !Array.isArray(rec.args) || typeof rec.args[0] !== "string") return false;
    const scriptArg = rec.args[0];
    const socketArg = typeof rec.args[1] === "string" ? rec.args[1] : "";
    const env = asRecord(rec.env);
    const hasCustomEnv = env !== null && Object.keys(env).some((k) => k !== "ELECTRON_RUN_AS_NODE");
    if (hasCustomEnv) return false;
    if (scriptArg === mcpScript && (!socketArg || socketArg === channel.socketPath)) return true;
    const isHikooBridgeName = /(?:^|[/\\])mcp-bridge\.js$/.test(scriptArg);
    const isHikooSocket =
      socketArg === channel.socketPath ||
      /(?:^|[/\\])(?:antigravity-(?:secretary-)?mcp\.sock|hikoo-ag-[0-9a-f]{12}[/\\][msr]\.sock)$/.test(socketArg);
    return isHikooBridgeName && isHikooSocket;
  }

  private isBoundElsewhere(channel: HostMcpChannel, convId: string): boolean {
    for (const other of this.mcpChannels.values()) {
      if (other !== channel && other.routes.has(convId)) return true;
    }
    return false;
  }

  async ensureDesktopSetup(configDir: string): Promise<{ conflictedChannels: Set<HostMcpName> }> {
    const sidecarScript = fileURLToPath(new URL("./sidecar-bridge.js", import.meta.url));
    const mcpScript = fileURLToPath(new URL("./mcp-bridge.js", import.meta.url));
    const isElectron = Boolean(process.versions.electron);

    // 1. Register documented Antigravity Sidecar (use /usr/bin/env ELECTRON_RUN_AS_NODE=1 when hosted inside Electron)
    const sidecarFile = join(configDir, "sidecars", SIDECAR_ID, "sidecar.json");
    const sidecarCmd = isElectron && process.platform !== "win32"
      ? { command: "/usr/bin/env", args: ["ELECTRON_RUN_AS_NODE=1", process.execPath, sidecarScript, this.bridgeSocketPath] }
      : { command: process.execPath, args: [sidecarScript, this.bridgeSocketPath] };
    const priorSidecar = await readOptionalJsonObject(sidecarFile);
    if (Array.isArray(priorSidecar.args) &&
        priorSidecar.args.some((arg) => typeof arg === "string" && basename(arg) === "sidecar-bridge.js" && arg !== sidecarScript))
      this.upgradedSetup = true;
    await this.writeJsonIfChanged(
      sidecarFile,
      {
        ...sidecarCmd,
        restart_policy: "always",
        display_name: "Hikoo Antigravity Bridge",
        description: "Bridges Hikoo Harness Adapter requests to local Antigravity ConversationService and agentapi.",
      },
      0o644,
    );

    // 2. Enable sidecar in config.json without clobbering user settings
    const configPath = join(configDir, "config.json");
    const cfg = await readOptionalJsonObject(configPath);
    const sidecars = asRecord(cfg.sidecars) ?? {};
    const current = asRecord(sidecars[SIDECAR_ID]) ?? {};
    if (current.enabled !== true) {
      sidecars[SIDECAR_ID] = { ...current, enabled: true, schemaVersion: 1 };
      await writeJsonAtomic(configPath, { ...cfg, sidecars }, { mode: 0o600 });
    }

    // 3. Merge stdio MCP bridge entries for official host MCP channels without touching user servers or loosening file mode
    const mcpConfigPath = join(configDir, "mcp_config.json");
    const existingMode = await stat(mcpConfigPath).then((st) => st.mode & 0o777, () => 0o600);
    const mcpDoc = await readOptionalJsonObject(mcpConfigPath);
    const servers = asRecord(mcpDoc.mcpServers) ?? {};
    const conflictedChannels = new Set<HostMcpName>();
    for (const channel of this.mcpChannels.values()) {
      if (
        Object.prototype.hasOwnProperty.call(servers, channel.name) &&
        !this.isHikooManagedMcpEntry(servers[channel.name], mcpScript, channel)
      ) {
        conflictedChannels.add(channel.name);
        continue;
      }
      const previous = asRecord(servers[channel.name]);
      if (Array.isArray(previous?.args) && previous.args[0] !== mcpScript) this.upgradedSetup = true;
      servers[channel.name] = {
        command: process.execPath,
        args: [mcpScript, channel.socketPath, channel.name],
        env: { ELECTRON_RUN_AS_NODE: "1" },
      };
    }
    await this.writeJsonIfChanged(mcpConfigPath, { ...mcpDoc, mcpServers: servers }, existingMode);

    const hooksPath = join(configDir, "hooks.json");
    const rawHooks = await readFile(hooksPath, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    let hooks: Record<string, unknown> | null;
    try { hooks = rawHooks?.trim() ? asRecord(JSON.parse(rawHooks)) : {}; }
    catch { return { conflictedChannels }; }
    if (!hooks) return { conflictedChannels };
    const hookScript = fileURLToPath(new URL("./hook-bridge.js", import.meta.url));
    const runAsNode = isElectron && process.platform !== "win32" ? "ELECTRON_RUN_AS_NODE=1 " : "";
    const command = runAsNode + [process.execPath, hookScript, this.hookSocketPath].map(quoteHookArgument).join(" ");
    if (Object.hasOwn(hooks, APPROVAL_HOOK_ID) && !isHikooApprovalHook(hooks[APPROVAL_HOOK_ID], hookScript, this.hookSocketPath, command)) {
      return { conflictedChannels };
    }
    const hooksMode = await stat(hooksPath).then(file => file.mode & 0o777, () => 0o600);
    await this.writeJsonIfChanged(hooksPath, {
      ...hooks,
      [APPROVAL_HOOK_ID]: { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command, timeout: 5 }] }] },
    }, hooksMode, true, rawHooks);
    return { conflictedChannels };
  }

  async trackMcpProxy(proxy: StdioMcpProxy): Promise<void> {
    const channel = this.mcpChannels.get(proxy.serverName)!;
    channel.proxies.add(proxy);
    if (await this.discoverTools(channel, proxy)) this.notifyToolsChanged(channel);
  }

  async refreshMcpTools(): Promise<void> {
    await Promise.all(Array.from(this.mcpChannels.values(), async (channel) => {
      const proxy = channel.routes.values().next().value ?? channel.proxies.values().next().value;
      if (proxy) await this.discoverTools(channel, proxy, true);
      this.notifyToolsChanged(channel);
    }));
  }

  private async discoverTools(channel: HostMcpChannel, proxy: StdioMcpProxy, includeEmpty = false): Promise<boolean> {
    if (channel.authoritative) return false;
    try {
      const reply = await proxy.forward({ jsonrpc: "2.0", id: "hikoo-discover", method: "tools/list", params: {} });
      const tools = asRecord(reply?.result)?.tools;
      if (Array.isArray(tools) && (includeEmpty || tools.length > 0)) return this.cacheProxyTools(channel, tools);
    } catch {}
    return false;
  }

  private cacheProxyTools(channel: HostMcpChannel, tools: unknown[]): Promise<boolean> {
    return this.cacheWriter.run(async () => {
      if (channel.authoritative || isDeepStrictEqual(channel.cachedTools, tools)) return false;
      channel.cachedTools = tools;
      channel.cacheMetadata = undefined;
      await this.writeJsonIfChanged(channel.toolsCachePath, { tools }, 0o600).catch(() => {});
      return true;
    });
  }

  untrackMcpProxy(proxy: StdioMcpProxy): void {
    this.mcpChannels.get(proxy.serverName)?.proxies.delete(proxy);
  }

  private notifyToolsChanged(channel: HostMcpChannel): void {
    for (const client of channel.clients) {
      if (!client.destroyed && client.writable) client.write(LIST_CHANGED);
    }
  }

  registerMcp(conversationId: string, proxy: StdioMcpProxy): void {
    const channel = this.mcpChannels.get(proxy.serverName)!;
    channel.routes.set(conversationId, proxy);
    channel.proxies.add(proxy);
  }

  unregisterMcp(conversationId: string, proxy: StdioMcpProxy): void {
    const routes = this.mcpChannels.get(proxy.serverName)?.routes;
    if (routes?.get(conversationId) === proxy) routes.delete(conversationId);
  }

  async callBridge<T = unknown>(method: string, params: Record<string, unknown> = {}, timeoutMs = 30_000): Promise<T> {
    const peer = this.bridgePeer;
    const sending = method === "conversation.create" || method === "conversation.send";
    if (!peer || peer.isClosed) {
      throw unavailable(desktopNotConnected, sending ? { code: "NOT_SENT" } : undefined);
    }
    const managed = method === "conversation.send" && typeof params.conversationId === "string"
      ? this.managedSessions.get(params.conversationId) : undefined;
    if (managed) managed.pendingSends++;
    try {
      return await peer.call<T>(method, params, timeoutMs);
    } catch (error) {
      const failure = isVortexError(error) ? error : undefined;
      if (failure?.code === "TIMEOUT") throw timeoutError(desktopTimeout);
      const message = failure?.code === "UNAVAILABLE" && bridgeMessages.has(failure.message) ? failure.message : undefined;
      // Older sidecars included the HTTP status in the error prefix before the response body.
      const oldStatus = /^ConversationService\/(?:CreateConversation|GetConversation) failed \(HTTP ([1-5]\d{2})\)/.exec(failure?.message ?? "");
      const status = failure?.details?.status ?? Number(oldStatus?.[1]);
      const hasStatus = typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599;
      if (!message && !hasStatus && peer.isClosed) throw unavailable(desktopDisconnected);
      const code = failure?.details?.code;
      const notSent = sending && code === "NOT_SENT" &&
        (message === desktopNotConnected || message === desktopNotSubmitted || message === desktopRefused || status === 429);
      const retryAfter = status === 429 && typeof failure?.details?.retryAfter === "string"
        ? redactLogText(failure.details.retryAfter.slice(0, 128)) : undefined;
      const quotaBody = status === 429 && typeof failure?.details?.quotaBody === "string"
        ? redactLogText(failure.details.quotaBody.slice(0, QUOTA_ERROR_TEXT_LIMIT)) : undefined;
      const details = {
        ...(hasStatus && { status }),
        ...(retryAfter && { retryAfter }),
        ...(quotaBody && { quotaBody }),
        ...(notSent ? { code: "NOT_SENT" } : message === desktopRefused && code === "ECONNREFUSED" ? { code: "ECONNREFUSED" } : {}),
      };
      throw unavailable(message ?? desktopRequestFailed, Object.keys(details).length ? details : undefined);
    } finally {
      if (managed) managed.pendingSends--;
    }
  }

  private async handleMcpRequest(channel: HostMcpChannel, raw: string): Promise<Record<string, unknown> | null> {
    let rpc: Record<string, unknown>;
    try {
      rpc = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return null;
    }
    const id = rpc.id;
    const method = typeof rpc.method === "string" ? rpc.method : "";
    const params = asRecord(rpc.params);
    const meta = asRecord(params?._meta);
    const convId =
      (typeof meta?.["antigravity.google/conversation_id"] === "string"
        ? meta["antigravity.google/conversation_id"]
        : undefined) ??
      (typeof meta?.["antigravity.google/root_conversation_id"] === "string"
        ? meta["antigravity.google/root_conversation_id"]
        : undefined);

    const proxy = convId
      ? channel.routes.get(convId)
      : method === "tools/list" || method === "initialize"
        ? (method === "tools/list" && channel.authoritative ? undefined :
          (channel.routes.values().next().value ?? channel.proxies.values().next().value))
        : undefined;

    if (!proxy) {
      if (id === undefined) return null;
      if (method === "initialize") {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: "2024-11-05",
            capabilities: { tools: { listChanged: true } },
            serverInfo: { name: channel.name, version: "0.1.0" },
          },
        };
      }
      if (method === "tools/list") {
        if (convId && this.isBoundElsewhere(channel, convId)) {
          return { jsonrpc: "2.0", id, result: { tools: [] } };
        }
        return { jsonrpc: "2.0", id, result: { tools: channel.cachedTools } };
      }
      if (method === "ping") return { jsonrpc: "2.0", id, result: {} };
      return {
        jsonrpc: "2.0",
        id,
        error: {
          code: -32000,
          message: `No active Hikoo session is bound to this Antigravity conversation. If this is an Antigravity CLI session, use the session-scoped MCP server (e.g. "${channel.name}-session") instead.`,
        },
      };
    }

    try {
      const forwarded = await proxy.forward(rpc);
      if (method === "tools/list") {
        const tools = asRecord(forwarded?.result)?.tools;
        if (Array.isArray(tools) && tools.length > 0) {
          await this.cacheProxyTools(channel, tools);
        }
      }
      return forwarded;
    } catch (error) {
      if (id === undefined) return null;
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32000, message: error instanceof Error ? error.message : String(error) },
      };
    }
  }

  async close(): Promise<void> {
    await this.started?.catch(() => {});
    await this.closeServers();
  }

  private async closeServers(): Promise<void> {
    this.managedSessions.clear();
    const hookServer = this.hookServer;
    this.hookServer = undefined;
    const hookClosed = hookServer?.listening ? new Promise<void>(done => hookServer.close(() => done())) : undefined;
    for (const socket of this.hookClients) socket.destroy();
    this.hookClients.clear();
    const bridgeServer = this.bridgeServer;
    this.bridgeServer = undefined;
    const bridgeClosed = bridgeServer?.listening
      ? new Promise<void>((done) => bridgeServer.close(() => done()))
      : undefined;
    this.bridgeSocket?.destroy();
    for (const channel of this.mcpChannels.values()) {
      const server = channel.server;
      channel.server = undefined;
      const closed = server?.listening ? new Promise<void>((done) => server.close(() => done())) : undefined;
      for (const client of channel.clients) client.destroy();
      channel.clients.clear();
      for (const proxy of channel.proxies) await proxy.close().catch(() => {});
      channel.proxies.clear();
      channel.routes.clear();
      await closed;
    }
    await bridgeClosed;
    await hookClosed;
    if (this.bindDir) {
      await rm(this.bindDir, { recursive: true, force: true }).catch(() => {});
      this.bindDir = undefined;
    }
  }
}
