import { createHash } from "node:crypto";
import { chmod, lstat, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  failedPrecondition, isSecretRef,
  type HarnessMcpServer, type HarnessSessionOptions,
} from "@hikoo-core/ai-law-contracts";
import { editConfig, ensureDir, parseJsonc, readConfigFile, SerialQueue, writeConfigFile, writeJsonAtomic,
  type ConfigFileSnapshot } from "@hikoo-core/ai-tide-core";

interface PreparedFile {
  path: string;
  key: string;
  created: boolean;
  hadMcpServers: boolean;
  previous: Map<string, unknown>;
  written: Map<string, unknown>;
}

interface PreparedConfig {
  refs: number;
  paths: string[];
  files: PreparedFile[];
  wrapperRoot: string;
  servers: NonNullable<HarnessSessionOptions["mcpServers"]>;
}

const prepared = new Map<string, PreparedConfig>();
const queue = new SerialQueue();

function expand(path: string) {
  return resolve(path.startsWith("~/") ? join(homedir(), path.slice(2)) : path);
}

function hikooHome() {
  return resolve(process.env.HIKOO_HOME?.trim() || join(homedir(), ".hikoo"));
}

function shellQuote(value: string) {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

async function exists(path: string) {
  return Boolean(await lstat(path).catch(() => undefined));
}

type Config = Record<string, unknown>;
type DesktopConfig = { value: Config; snapshot?: ConfigFileSnapshot };
const asConfig = (value: unknown): Config | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Config : undefined;

async function readConfig(file: string, key: string): Promise<DesktopConfig> {
  try {
    const snapshot = key === "context_servers" ? await readConfigFile(file) : undefined;
    const value = asConfig(snapshot ? parseJsonc(snapshot.text ?? "{}\n") : JSON.parse(await readFile(file, "utf8")));
    if (!value) throw failedPrecondition("Desktop app MCP config must be a JSON object.");
    return { value, snapshot };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { value: {} };
    if (error instanceof SyntaxError) throw failedPrecondition(`Desktop app MCP config is not valid JSON: ${file}`);
    throw error;
  }
}

async function writeConfig(file: PreparedFile, previous: DesktopConfig, config: Config) {
  if (!previous.snapshot) return writeJsonAtomic(file.path, config);
  const before = asConfig(previous.value[file.key]), after = asConfig(config[file.key]);
  const edits = before && after ? [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter(name => !isDeepStrictEqual(before[name], after[name]))
    .map(name => ({ path: [file.key, name], value: after[name] }))
    : [{ path: [file.key], value: config[file.key] }];
  const { text } = editConfig(previous.snapshot.text ?? "{}\n", "jsonc", edits);
  await writeConfigFile(previous.snapshot, text);
}

function stringEntries(value: Record<string, unknown> | undefined, server: string, kind: "env" | "headers") {
  const result: Record<string, string> = {};
  for (const [name, raw] of Object.entries(value ?? {})) {
    if (isSecretRef(raw)) throw failedPrecondition(`Unresolved SecretRef on desktop MCP server "${server}".`);
    if (typeof raw !== "string") throw failedPrecondition(`Invalid ${kind} value on desktop MCP server "${server}".`);
    result[name] = raw;
  }
  return result;
}

async function wrapperFor(server: Extract<HarnessMcpServer, { transport: "stdio" }>, wrapperRoot: string) {
  const env = stringEntries(server.env, server.name, "env");
  for (const name of Object.keys(env)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))
      throw failedPrecondition(`Invalid environment variable name "${name}" on desktop MCP server "${server.name}".`);
  }
  await ensureDir(wrapperRoot);
  const file = join(wrapperRoot, server.name.replace(/[^a-z0-9._-]+/gi, "-") + ".sh");
  const lines = [
    "#!/bin/sh",
    ...(server.cwd ? [`cd ${shellQuote(server.cwd)} || exit 1`] : []),
    ...Object.entries(env).map(([name, value]) => `export ${name}=${shellQuote(value)}`),
    ["exec", shellQuote(server.command), ...(server.args ?? []).map(shellQuote)].join(" "),
  ];
  await writeFile(file, lines.join("\n") + "\n", { mode: 0o700 });
  await chmod(file, 0o700);
  return file;
}

async function configEntry(server: HarnessMcpServer, wrapperRoot: string, includeType: boolean) {
  if (server.transport === "stdio") {
    const wrap = isAbsolute(server.command) && (server.name.startsWith("hikoo-") || /\s/.test(server.command));
    const wrapper = wrap ? await wrapperFor(server, wrapperRoot) : undefined;
    const env = stringEntries(server.env, server.name, "env");
    return {
      ...(includeType && { type: "stdio" }),
      command: wrapper ? "/bin/sh" : server.command,
      args: wrapper ? [wrapper] : server.args ?? [],
      ...(server.cwd && !wrapper ? { cwd: server.cwd } : {}),
      ...(!wrapper && Object.keys(env).length ? { env } : {}),
    };
  }
  const headers = stringEntries(server.headers, server.name, "headers");
  return {
    ...(includeType && { type: server.transport }),
    url: server.url,
    ...(Object.keys(headers).length ? { headers } : {}),
  };
}

async function targetFiles(paths: string[]) {
  const existing: string[] = [];
  for (const path of paths) if (await exists(path)) existing.push(path);
  return existing.length ? existing : [paths[0]];
}

async function mergeServers(
  file: PreparedFile,
  servers: NonNullable<HarnessSessionOptions["mcpServers"]>,
  wrapperRoot: string,
) {
  const snapshot = await readConfig(file.path, file.key);
  const config = { ...snapshot.value };
  const existing = config[file.key];
  const table = existing && typeof existing === "object" && !Array.isArray(existing)
    ? { ...(existing as Record<string, unknown>) } : {};
  for (const server of servers) {
    const name = server.name.trim();
    if (!name) continue;
    const occupied = Object.hasOwn(table, name) && !file.written.has(name);
    if (!file.previous.has(name)) file.previous.set(name, table[name]);
    if (occupied && !name.startsWith("hikoo-"))
      throw failedPrecondition(`Desktop app already defines an MCP server named "${name}".`,
        { code: "MCP_NAME_CONFLICT", server: name });
    const entry = await configEntry(server, wrapperRoot, file.key !== "context_servers");
    table[name] = entry;
    file.written.set(name, entry);
  }
  config[file.key] = table;
  await writeConfig(file, snapshot, config);
}

export function prepareDesktopMcpConfig(
  profile: { targetId: string; mcpConfigPaths?: string[]; mcpConfigKey?: string },
  servers: HarnessSessionOptions["mcpServers"],
): Promise<{ cleanup: () => Promise<void> }> {
  return queue.run(() => prepareQueued(profile, servers ?? []));
}

async function prepareQueued(
  profile: { targetId: string; mcpConfigPaths?: string[]; mcpConfigKey?: string },
  servers: NonNullable<HarnessSessionOptions["mcpServers"]>,
): Promise<{ cleanup: () => Promise<void> }> {
  if (!profile.mcpConfigPaths?.length) return { cleanup: async () => {} };
  const mcpKey = profile.mcpConfigKey?.trim() || "mcpServers";
  const paths = [...new Set(profile.mcpConfigPaths.map(expand))];
  const memberKeys = servers.flatMap(server => {
    const keyFile = server.transport === "stdio" ? server.env?.HIKOO_MEMBER_KEY_FILE : undefined;
    return typeof keyFile === "string" ? [keyFile] : [];
  });
  const key = JSON.stringify([profile.targetId, mcpKey, paths, memberKeys]);
  const current = prepared.get(key);
  if (current && isDeepStrictEqual(current.servers, servers)) {
    current.refs += 1;
    return configLease(key);
  }
  if ([...prepared.values()].some(entry => entry.paths.some(path => paths.includes(path)))) {
    throw failedPrecondition("The desktop app MCP config is already bound to another session.", {
      code: "DESKTOP_MCP_BINDING_CONFLICT",
    });
  }
  const scope = createHash("sha256").update(key).digest("hex").slice(0, 16);
  const wrapperRoot = join(hikooHome(), "runtime", "desktop-mcp", `${profile.targetId}-${scope}`);
  const files: PreparedFile[] = [];
  for (const path of servers.length ? await targetFiles(paths) : []) {
    await ensureDir(dirname(path));
    const created = !(await exists(path));
    const config = created ? {} : (await readConfig(path, mcpKey)).value;
    files.push({ path, key: mcpKey, created, hadMcpServers: Object.hasOwn(config, mcpKey),
      previous: new Map(), written: new Map() });
  }
  prepared.set(key, { refs: 1, paths, files, wrapperRoot, servers });
  try {
    for (const file of files) await mergeServers(file, servers, wrapperRoot);
  } catch (error) {
    prepared.delete(key);
    await Promise.all(files.map((file) => restore(file))).catch(() => undefined);
    await rm(wrapperRoot, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
  return configLease(key);
}

function configLease(key: string) {
  let cleaning: Promise<void> | undefined;
  return { cleanup: () => cleaning ??= queue.run(() => release(key)) };
}

async function release(key: string) {
  const entry = prepared.get(key);
  if (!entry) return;
  entry.refs -= 1;
  if (entry.refs > 0) return;
  prepared.delete(key);
  try {
    await Promise.all(entry.files.map((file) => restore(file)));
  } finally {
    if (entry.files.length) await rm(entry.wrapperRoot, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function restore(file: PreparedFile) {
  if (!(await exists(file.path))) return;
  const snapshot = await readConfig(file.path, file.key);
  const config = { ...snapshot.value };
  const existing = config[file.key];
  const table = existing && typeof existing === "object" && !Array.isArray(existing)
    ? { ...(existing as Record<string, unknown>) } : {};
  for (const [name, written] of file.written) {
    if (!isDeepStrictEqual(table[name], written)) continue;
    const previous = file.previous.get(name);
    if (previous === undefined) delete table[name];
    else table[name] = previous;
  }
  if (file.hadMcpServers || Object.keys(table).length) config[file.key] = table;
  else delete config[file.key];
  if (file.created && Object.keys(config).length === 0) {
    await rm(file.path, { force: true });
    return;
  }
  await writeConfig(file, snapshot, config);
}
