import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { HarnessNativeAssets } from "@hikoo-core/ai-law-contracts";
import { nativeMcpEntries, scanNativePlugins, scanNativeSkills } from "@hikoo-core/ai-tide-core/adapter";
import { asRecord, asString } from "./app-server.js";

export const codexConfigDir = () => process.env.CODEX_HOME || join(homedir(), ".codex");

export function positiveSafeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

// Consume unclosed strings to the end of their line or file to avoid rescanning them.
const TOML_TOKEN = /"""(?:\\[\s\S]|(?!""")[^\\])*(?:"""|\\?$)|'''(?:(?!''')[\s\S])*(?:'''|$)|"(?:\\[^\r\n]|[^"\\\r\n])*(?:"|\\?(?=[\r\n]|$))|'[^'\r\n]*'|#[^\r\n]*/g;
const TABLE_HEADING = /^[ \t]*\[[^\r\n]*\][ \t]*$/;
const ROOT_CONTEXT_WINDOW = /^[ \t]*(?:model_context_window|"model_context_window"|'model_context_window')[ \t]*=[ \t]*(\+?[1-9](?:_?[0-9])*)[ \t]*$/;

export function parseCodexConfigContextWindow(contents: string): number | undefined {
  const stripped = contents.replace(/^\uFEFF/, "").replace(TOML_TOKEN, (token) => {
    if (token.startsWith("#")) return "";
    if (token.startsWith('"""')) return '""';
    if (token.startsWith("'''")) return "''";
    return token;
  });
  for (const line of stripped.split(/\r?\n/)) {
    if (TABLE_HEADING.test(line)) break;
    const match = ROOT_CONTEXT_WINDOW.exec(line);
    if (!match) continue;
    const tokens = positiveSafeInt(Number(match[1].replaceAll("_", "")));
    if (tokens !== undefined) return tokens;
  }
  return undefined;
}

export function readCodexConfigContextWindow(home: string): Promise<number | undefined> {
  return readFile(join(home, "config.toml"), "utf8").then(parseCodexConfigContextWindow, () => undefined);
}

export function parseCodexModelsCacheContextWindows(contents: string): Map<string, number> {
  const windows = new Map<string, number>();
  let parsed: unknown;
  try { parsed = JSON.parse(contents); }
  catch { return windows; }
  const models = asRecord(parsed)?.models;
  if (!Array.isArray(models)) return windows;
  for (const model of models) {
    const row = asRecord(model);
    const tokens = positiveSafeInt(row?.context_window);
    if (tokens === undefined) continue;
    for (const key of [asString(row?.slug), asString(row?.id), asString(row?.model)]) {
      if (key && !windows.has(key)) windows.set(key, tokens);
    }
  }
  return windows;
}

export function readCodexModelsCacheContextWindows(home: string): Promise<Map<string, number>> {
  return readFile(join(home, "models_cache.json"), "utf8").then(parseCodexModelsCacheContextWindows, () => new Map());
}

const quoted = /"(?:[^"\\]|\\.)*"|'[^']*'/.source;
const key = "(?:" + quoted + "|[A-Za-z0-9_-]+)";
const section = new RegExp("^mcp_servers\\.(" + key + ")(?:\\.(env|http_headers|headers|env_http_headers))?$");
const assignments = new RegExp("^\\s*(" + key + ")\\s*=\\s*(" + quoted + "|\\[[^\\]]*\\]|\\{[^}]*\\}|true|false)\\s*$", "gm");
const inlineBindings = new RegExp("(" + key + ")\\s*=\\s*(" + quoted + ")", "g");
const unquote = (value: string): string => value.startsWith("'") ? value.slice(1, -1) : value.startsWith('"') ? JSON.parse(value) : value;

// MCP configuration uses scalar values, arguments, and string-valued environment/header tables.
function mcpServers(contents: string) {
  const text = contents.replace(new RegExp(quoted + "|#[^\\n]*", "g"), part => part.startsWith("#") ? "" : part);
  const blocks = text.split(/^[ \t]*\[([^\]\r\n]+)\][ \t]*$/gm), servers = new Map<string, Record<string, unknown>>();
  for (let index = 1; index < blocks.length; index += 2) {
    const heading = section.exec(blocks[index].trim());
    if (!heading) continue;
    const name = unquote(heading[1]), config = servers.get(name) ?? {};
    const table = heading[2] === "http_headers" ? "headers" : heading[2];
    const values: Record<string, unknown> = {};
    for (const [, rawKey, rawValue] of blocks[index + 1].matchAll(assignments)) {
      const field = unquote(rawKey), value = rawValue.trim();
      const parsed = value.startsWith("[") ? [...value.matchAll(new RegExp(quoted, "g"))].map(([item]) => unquote(item))
        : value.startsWith("{") ? Object.fromEntries([...value.matchAll(inlineBindings)].map(([, k, v]) => [unquote(k), unquote(v)]))
        : value === "true" ? true : value === "false" ? false : unquote(value);
      values[field === "http_headers" ? "headers" : field] = parsed;
    }
    Object.assign(config, table ? { [table]: values } : values);
    servers.set(name, config);
  }
  return Object.fromEntries(servers);
}

export async function discoverCodexNativeAssets(): Promise<HarnessNativeAssets> {
  const root = codexConfigDir(), file = join(root, "config.toml");
  const [contents, local, common, plugins] = await Promise.all([
    readFile(file, "utf8").catch(error => { if (error.code !== "ENOENT") throw error; return ""; }),
    scanNativeSkills(join(root, "skills")), scanNativeSkills(join(homedir(), ".agents", "skills")),
    Promise.all(["plugins", "rules", "prompts"].map(kind => scanNativePlugins(join(root, kind)))),
  ]);
  return { skills: [...local, ...common], mcps: nativeMcpEntries(file, mcpServers(contents)), plugins: plugins.flat() };
}
