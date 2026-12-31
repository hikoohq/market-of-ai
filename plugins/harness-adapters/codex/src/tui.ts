import { open, readFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { notSupported, type HarnessMcpServer, type HarnessSessionOptions, type HarnessTuiPrepareOptions,
  type HarnessTuiPreparedLaunch } from "@hikoo-core/ai-law-contracts";
import { isPathWithin, readJsonlWindow } from "@hikoo-core/ai-tide-core";
import { composeTuiCleanups, createTuiTempDir, prepareStandardCliTuiLaunch, resolveMcpPairs } from "@hikoo-core/ai-tide-core/adapter";
import { findCodexRolloutFile } from "./history.js";
import { hasThreadHeader } from "./turn-models.js";
import { appendCodexContextWindowArgs } from "./launch.js";
import { mountCodexSkills } from "./skills-mount.js";

const missing = (error: NodeJS.ErrnoException) => {
  if (error.code !== "ENOENT") throw error;
};

const codexHostMarkers = {
  "hikoo-group-chat": "# BEGIN HIKOO-GROUP-CHAT",
  "hikoo-secretary": "# BEGIN HIKOO-SECRETARY",
  "hikoo-relay": "# BEGIN HIKOO-RELAY",
} as const;

const tomlKey = (name: string) => /^[A-Za-z0-9_-]+$/.test(name) ? name : JSON.stringify(name);
type TomlValue = string | boolean | string[] | { [key: string]: TomlValue };
const tomlValue = (value: TomlValue): string => typeof value !== "object" || Array.isArray(value)
  ? JSON.stringify(value)
  : "{ " + Object.entries(value).map(([key, item]) => tomlKey(key) + " = " + tomlValue(item)).join(", ") + " }";

async function configureCodexMcp(args: string[], codexHome: string, options: HarnessSessionOptions, env: Record<string, string>) {
  const config = await readFile(join(codexHome, "config.toml"), "utf8").catch(missing) ?? "";
  const overrideStart = args.length;
  const quotedServers: Record<string, TomlValue> = Object.create(null);
  const injected = new Set<string>();
  const inject = (key: string, value: string) => {
    env[key] = value;
    injected.add(key);
    return key;
  };
  const put = (key: string, value: TomlValue) => args.push("-c", key + "=" + tomlValue(value));
  const serverOverrides = (name: string, fields: Record<string, TomlValue>) => {
    // Codex splits override paths on dots. Quote non-bare names inside a TOML value instead.
    if (tomlKey(name) !== name) quotedServers[name] = fields;
    else for (const [key, value] of Object.entries(fields)) put("mcp_servers." + name + "." + key, value);
  };
  const stdio = (server: Extract<HarnessMcpServer, { transport: "stdio" }>) => serverOverrides(server.name, {
    command: server.command, args: server.args ?? [], ...(server.cwd ? { cwd: resolve(server.cwd) } : {}),
    env_vars: Object.entries(resolveMcpPairs(server.env)).map(([key, value]) => inject(key, value)), enabled: true,
  });
  for (const [name, marker] of Object.entries(codexHostMarkers)) {
    const prefix = "mcp_servers." + name + ".";
    const server = options.mcpServers?.find((item): item is Extract<HarnessMcpServer, { transport: "stdio" }> =>
      item.name === name && item.transport === "stdio" && basename(item.args?.[0] ?? "") === "host-mcp.mjs");
    if (!server) {
      if (config.split(/\r?\n/).includes(marker)) args.push("-c", prefix + "enabled=false");
      continue;
    }
    stdio(server);
  }
  let nextHeader = 0;
  for (const server of options.mcpServers ?? []) {
    if (Object.hasOwn(codexHostMarkers, server.name)) continue;
    if (server.transport === "stdio") {
      stdio(server);
      continue;
    }
    if (server.transport === "sse") throw notSupported(`Codex does not support SSE MCP server "${server.name}".`);
    const fields: Record<string, TomlValue> = { url: server.url, enabled: true };
    const headers: Record<string, string> = Object.create(null);
    for (const [header, value] of Object.entries(resolveMcpPairs(server.headers))) {
      const token = header.toLowerCase() === "authorization" ? /^Bearer[ \t]+(.+)$/i.exec(value)?.[1]?.trim() : undefined;
      const key = inject("VORTEX_CODEX_MCP_" + nextHeader++, token || value);
      if (token) fields.bearer_token_env_var = key;
      else headers[header] = key;
    }
    if (Object.keys(headers).length) fields.env_http_headers = headers;
    serverOverrides(server.name, fields);
  }
  if (Object.keys(quotedServers).length) args.splice(overrideStart, 0, "-c", "mcp_servers=" + tomlValue(quotedServers));
  if (injected.size) put("shell_environment_policy.exclude", [...injected]);
}

async function launchThread(logDir: string, home: string, cwd: string) {
  const file = await open(join(logDir, "codex-tui.log"), "r").catch(missing);
  if (!file) return;
  const { lines } = await file.stat().then(({ size }) => readJsonlWindow(file, size, 64 * 1024)).finally(() => file.close());
  // A concurrent CLI can create a rollout in the same directory. Only this launch's session span is evidence.
  const seen = new Set<string>();
  let match: string | undefined;
  for (const { text } of lines) {
    const id = /\b(?:INFO|DEBUG|WARN|ERROR|TRACE)\s+session_loop\{thread_id="?([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})"?(?:\s|\})/i.exec(text)?.[1];
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const path = await findCodexRolloutFile(home, id);
    if (!path || !isPathWithin(join(home, "sessions"), path) || !await hasThreadHeader(path, id, cwd).catch(() => false)) continue;
    if (match) return;
    match = id;
  }
  return match;
}

export async function prepareTuiLaunch(prepareOptions: HarnessTuiPrepareOptions): Promise<HarnessTuiPreparedLaunch> {
  const { options, outerWriteBoundary } = prepareOptions;
  const spec = options.environment;
  const prepared = await prepareStandardCliTuiLaunch({ prepareOptions });
  const { args, env, nativeSessionId } = prepared;
  const cwd = resolve(options.cwd);
  const explicitHome = spec?.configDir ?? spec?.homeDir ?? env.CODEX_HOME;
  const codexHome = resolve(explicitHome ?? join(env.HOME, ".codex"));
  if (nativeSessionId) args.push("resume", nativeSessionId);
  args.push("-C", cwd);
  const permissionMode = options.omitTools ? undefined : options.permissionMode;
  const modes = { inherit: undefined, "read-only": "read-only", edits: "workspace-write", "full-access": "danger-full-access" };
  const sandbox = outerWriteBoundary ? "danger-full-access" : modes[permissionMode ?? "inherit"];
  if (!options.omitTools && sandbox) args.push("-c", "sandbox_mode=" + JSON.stringify(sandbox));
  if (permissionMode === "read-only" || permissionMode === "full-access") args.push("-c", 'approval_policy="never"');
  if (options.model) args.push("-m", options.model);
  if (!nativeSessionId && options.systemPrompt) args.push("-c", "developer_instructions=" + tomlValue(options.systemPrompt));
  if (explicitHome) {
    env.CODEX_HOME = codexHome;
    env.CODEX_SQLITE_HOME = resolve(spec?.dataDir ?? env.CODEX_SQLITE_HOME ?? codexHome);
    args.push("-c", 'cli_auth_credentials_store="file"', "-c", "sqlite_home=" + JSON.stringify(env.CODEX_SQLITE_HOME));
  }
  if (options.reasoningEffort) args.push("-c", "model_reasoning_effort=" + JSON.stringify(options.reasoningEffort));
  appendCodexContextWindowArgs(args, options.contextWindowTokens);
  if (options.modelEndpoint) {
    env.HIKOO_GATEWAY_API_KEY = options.modelEndpoint.apiKey;
    args.push("-c", 'model_provider="hikoo_gateway"', "-c", 'model_providers.hikoo_gateway.name="HikooGateway"',
      "-c", "model_providers.hikoo_gateway.base_url=" + JSON.stringify(options.modelEndpoint.baseUrl),
      "-c", 'model_providers.hikoo_gateway.wire_api="responses"', "-c", 'model_providers.hikoo_gateway.env_key="HIKOO_GATEWAY_API_KEY"');
  }
  await configureCodexMcp(args, codexHome, options, env);
  for (const dir of new Set(options.extraDirs?.map(path => resolve(cwd, path)))) args.push("--add-dir", dir);

  const log = prepareOptions.discoverNativeSession && !nativeSessionId && options.action === "new"
    ? await createTuiTempDir(prepareOptions.sandboxTempRoot) : undefined;
  if (log) {
    args.push("-c", "log_dir=" + JSON.stringify(log.dir));
    prepared.discoverNativeSession = () => launchThread(log.dir, codexHome, cwd);
    prepared.cleanup = log.cleanup;
  }
  if (!options.skills?.length) return prepared;
  try {
    const { cleanup } = await mountCodexSkills(codexHome, options.skills);
    return { ...prepared, cleanup: log ? composeTuiCleanups([log.cleanup, cleanup]) : cleanup };
  } catch (error) {
    await log?.cleanup();
    throw error;
  }
}
