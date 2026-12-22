import { constants } from "node:fs";
import { open, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { invalidArgument, notSupported, type HarnessLaunchPlan, type HarnessNativeCommand } from "@hikoo-core/ai-law-contracts";
import { splitFrontmatter } from "@hikoo-core/ai-scroll-spec";
import type { JsonRpcPeer } from "@hikoo-core/ai-tide-core";
import { asRecord, asString } from "./app-server.js";
import { codexHistoryHome } from "./history.js";

const MAX_PROMPT_BYTES = 256 * 1024;
const PROMPT_HEADER_BYTES = 4 * 1024;
const MAX_SKILL_SCAN_DEPTH = 4;
export const SKILLS_LIST_TIMEOUT_MS = 2_000;

export type CodexCommandSkill = { command: HarnessNativeCommand; input: { type: "skill"; name: string; path: string } };

const validName = (name: string) => name.length > 0 && name.length <= 128 && !/[\s/\\\p{Cc}]/u.test(name);
const singleLine = (value: unknown) => asString(value)?.replace(/[\s\p{Cc}]+/gu, " ").trim() || undefined;

export async function discoverCodexCommandSkills(peer: JsonRpcPeer, cwd: string, forceReload = false): Promise<CodexCommandSkill[] | undefined> {
  const directory = await realpath(cwd).catch(() => cwd);
  const result = asRecord(await peer.call("skills/list", { cwds: [directory], forceReload }, SKILLS_LIST_TIMEOUT_MS).catch(() => undefined));
  if (!Array.isArray(result?.data)) return;
  const scope = result.data.map(asRecord).find(row => row?.cwd === directory);
  if (!Array.isArray(scope?.skills)) return;
  const skills = new Map<string, CodexCommandSkill>();
  for (const raw of scope.skills) {
    const skill = asRecord(raw);
    const path = asString(skill?.path), name = asString(skill?.name);
    if (skill?.enabled !== true || !name || !validName(name) || !path || !isAbsolute(path) || basename(path) !== "SKILL.md") continue;
    const commandName = `skill:${basename(dirname(path))}`;
    if (!validName(commandName) || skills.has(commandName.toLowerCase())) continue;
    const description = singleLine(skill.description);
    skills.set(commandName.toLowerCase(), {
      command: { name: commandName, source: "skill", dispatch: "rpc", ...(description && { description }) },
      input: { type: "skill", name, path },
    });
  }
  return [...skills.values()];
}

export async function fingerprintCodexSkillInputs(launch: HarnessLaunchPlan, commandSkills: readonly CodexCommandSkill[]): Promise<string> {
  const cwd = await realpath(launch.cwd).catch(() => resolve(launch.cwd));
  const codexHome = resolve(cwd, codexHistoryHome({ env: launch.env }));
  const home = launch.env.HOME ?? launch.env.USERPROFILE ?? homedir();
  const directories = new Set([join(codexHome, "skills"), resolve(cwd, home, ".agents", "skills")]);
  const paths = new Set([join(codexHome, "config.toml"), ...commandSkills.map(({ input }) => input.path)]);
  for (let root = cwd; ; root = dirname(root)) {
    directories.add(join(root, ".agents", "skills"));
    directories.add(join(root, ".codex", "skills"));
    paths.add(join(root, ".codex", "config.toml"));
    if (root === dirname(root)) break;
  }

  const scan = async (directory: string, depth: number): Promise<void> => {
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
    if (entries.some(({ name }) => name === "SKILL.md")) {
      paths.add(join(directory, "SKILL.md"));
      return;
    }
    if (depth >= MAX_SKILL_SCAN_DEPTH) return;
    await Promise.all(entries.map(entry => {
      if (entry.name === ".git" || entry.name === "node_modules") return;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) return scan(path, depth + 1);
      if (entry.isSymbolicLink()) paths.add(join(path, "SKILL.md"));
    }));
  };
  await Promise.all([...directories].map(directory => scan(directory, 0)));
  const stamps = await Promise.all([...paths].sort().map(async path => {
    const info = await stat(path).catch(() => undefined);
    return [path, info?.mtimeMs, info?.size, info?.ino];
  }));
  return JSON.stringify(stamps);
}

async function promptFiles(launch: HarnessLaunchPlan) {
  const files = new Map<string, string>();
  for (const [root, subpath] of [[launch.cwd, ".codex/prompts"], [codexHistoryHome({ env: launch.env }), "prompts"]]) {
    const actualRoot = await realpath(resolve(root)).catch(() => undefined);
    if (!actualRoot) continue;
    const directory = join(actualRoot, subpath);
    // Both parent components and final entries must stay in the chosen workspace or identity.
    if (await realpath(directory).catch(() => undefined) !== directory) continue;
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const name = `prompts:${entry.name.slice(0, -3)}`;
      if (entry.name.length <= 3 || !/\.md$/i.test(entry.name) || !entry.isFile() || !validName(name)) continue;
      const key = name.toLowerCase();
      if (!files.has(key)) files.set(key, join(directory, entry.name));
    }
  }
  return files;
}

async function readPrompt(path: string, limit: number) {
  if (await realpath(path).catch(() => undefined) !== path) return;
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => undefined);
  if (!file) return;
  try {
    const stat = await file.stat();
    if (!stat.isFile() || !stat.size || stat.size > MAX_PROMPT_BYTES) return;
    const buf = Buffer.alloc(Math.min(stat.size, limit));
    const { bytesRead } = await file.read(buf, 0, buf.length, 0);
    const markdown = buf.toString("utf8", 0, bytesRead);
    const document = splitFrontmatter(markdown, { stringScalars: true });
    return { data: document?.data, body: document?.body ?? markdown };
  } finally { await file.close(); }
}

export async function discoverCodexPrompts(launch: HarnessLaunchPlan): Promise<HarnessNativeCommand[]> {
  const commands: HarnessNativeCommand[] = [];
  for (const path of (await promptFiles(launch)).values()) {
    const document = await readPrompt(path, PROMPT_HEADER_BYTES).catch(() => undefined);
    if (!document?.body.trim()) continue;
    const description = singleLine(document.data?.description);
    const argHint = singleLine(document.data?.["argument-hint"] ?? document.data?.argument_hint);
    commands.push({ name: `prompts:${basename(path).slice(0, -3)}`, source: "project", dispatch: "rpc",
      ...(description && { description }), ...(argHint && { argHint }) });
  }
  return commands;
}

function tokenizeArguments(args: string): string[] {
  const tokens: string[] = [];
  const word = /\s*((?:"(?:[^"\\]|\\[\s\S])*"|'[^']*'|\\[\s\S]|[^\s"'\\])+)/gy;
  for (const text = args.trim(); word.lastIndex < text.length;) {
    const match = word.exec(text);
    if (!match) throw invalidArgument("Unclosed quote or escape in Codex prompt arguments.");
    tokens.push(match[1].replace(/"((?:[^"\\]|\\[\s\S])*)"|'([^']*)'|\\([\s\S])/g,
      (_part, double: string | undefined, single: string | undefined, escaped: string | undefined) =>
        double?.replace(/\\(["\\$`\n])/g, (_escape, value: string) => value === "\n" ? "" : value) ?? single ?? escaped ?? ""));
  }
  return tokens;
}

export async function expandCodexPrompt(launch: HarnessLaunchPlan, name: string, args: string): Promise<string> {
  const path = (await promptFiles(launch)).get(name.toLowerCase());
  const prompt = path && await readPrompt(path, MAX_PROMPT_BYTES).catch(() => undefined);
  if (!prompt || !prompt.body.trim()) throw notSupported("Unknown or unreadable Codex prompt.");
  const tokens = tokenizeArguments(args);
  const variables = /\$\$|\$([A-Z][A-Z0-9_]*)/g;
  const named = [...prompt.body.matchAll(variables)].flatMap(([, key]) => key && key !== "ARGUMENTS" ? [key] : []);
  if (!named.length) {
    const joined = tokens.join(" ");
    return prompt.body.replace(/\$\$|\$ARGUMENTS|\$([1-9])/g, (part, digit: string | undefined) =>
      part === "$$" ? part : digit ? tokens[Number(digit) - 1] ?? "" : joined);
  }
  const values = new Map<string, string>();
  for (const token of tokens) {
    const delimiter = token.indexOf("=");
    if (delimiter < 1) throw invalidArgument("Use key=value for named Codex prompt arguments.");
    values.set(token.slice(0, delimiter), token.slice(delimiter + 1));
  }
  const missing = [...new Set(named)].filter(key => !values.has(key));
  if (missing.length) throw invalidArgument(`Missing Codex prompt arguments: ${missing.join(", ")}.`);
  return prompt.body.replace(variables, (part, key: string | undefined) => key ? values.get(key) ?? part : part);
}
