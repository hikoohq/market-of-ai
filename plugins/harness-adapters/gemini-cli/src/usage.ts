import { basename, join } from "node:path";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import type { HarnessReadUsageOptions, HarnessUsageRecord } from "@hikoo-core/ai-law-contracts";
import { walkFiles } from "@hikoo-core/ai-tide-core";
import { collectExtraUsageTargets, scanLocalUsage, usageCount, usageId, usageJsonLines, usageObject, usageText, usageTime } from "@hikoo-core/ai-tide-core/adapter";

const HEADER_BYTES = 64 * 1024;

const sessionFile = (path: string) => basename(path).startsWith("session-") && /\.jsonl?$/.test(path);

async function readSessionId(path: string): Promise<string | undefined> {
  try {
    if (await realpath(path) !== path) return;
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile()) return;
      const buffer = Buffer.alloc(Math.min(info.size, HEADER_BYTES));
      let used = 0;
      while (used < buffer.length) {
        const { bytesRead } = await file.read(buffer, used, buffer.length - used, used);
        if (!bytesRead) break;
        used += bytesRead;
      }
      const raw = buffer.subarray(0, used).toString("utf8");
      const newline = path.endsWith(".jsonl") ? raw.indexOf("\n") : -1;
      if (newline >= 0 || info.size <= used) {
        const row = usageObject(JSON.parse(newline >= 0 ? raw.slice(0, newline) : raw));
        return typeof row?.sessionId === "string" ? row.sessionId : undefined;
      }
      // Gemini writes sessionId as the first property in both legacy JSON and JSONL metadata.
      // Read only the bounded prefix of a large transcript rather than parsing all messages.
      const match = /^\s*\{\s*"sessionId"\s*:\s*("(?:[^"\\]|\\.)*")\s*[,}]/.exec(raw);
      const value = match && JSON.parse(match[1]);
      return typeof value === "string" ? value : undefined;
    } finally { await file.close(); }
  } catch { return; }
}

export async function findGeminiSessionFile(geminiDir: string, sessionId: string): Promise<string | undefined> {
  const tmp = join(geminiDir, "tmp");
  const info = await lstat(tmp).catch(() => undefined);
  if (!info?.isDirectory()) return;
  const root = await realpath(tmp).catch(() => undefined);
  if (!root) return;
  const paths = (await walkFiles(root, "").catch(() => []))
    .filter(sessionFile);
  const matches: string[] = [];
  for (const path of paths) {
    if (await readSessionId(path) === sessionId) matches.push(path);
  }
  if (matches.length === 1) return matches[0];
  if (matches.length === 2) {
    const legacy = matches.find(path => path.endsWith(".json"));
    const jsonl = matches.find(path => path.endsWith(".jsonl"));
    if (legacy && jsonl === legacy + "l") return jsonl;
  }
}

function messageUsage(msg: Record<string, unknown>, type: string, usageRoot: string, sessionId: string, index: number,
  fallbackTime?: string): HarnessUsageRecord | undefined {
  if (type !== "gemini" && type !== "assistant" && type !== "model") return;
  const tokens = usageObject(msg.tokens) ?? usageObject(msg.usage);
  if (!tokens) return;
  const inputTokens = usageCount(tokens.input) ?? usageCount(tokens.promptTokens);
  const outputTokens = usageCount(tokens.output) ?? usageCount(tokens.candidatesTokens);
  const cacheReadTokens = usageCount(tokens.cached);
  const reasoningTokens = usageCount(tokens.thoughts);
  if (inputTokens === undefined && outputTokens === undefined && cacheReadTokens === undefined && reasoningTokens === undefined) {
    return;
  }
  const ts = usageTime(msg.timestamp) ?? fallbackTime;
  if (!ts) return;
  const model = usageText(msg.model);
  const messageId = usageText(msg.id);
  const id = messageId ? usageId(usageRoot, sessionId, messageId) : usageId(usageRoot, sessionId, String(index), ts);
  if (!id) return;
  return {
    id,
    ts,
    nativeSessionId: sessionId,
    ...(model ? { model } : {}),
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
  };
}

export async function readUsage(targetId: string, geminiDir: string, options: HarnessReadUsageOptions = {}) {
  const targets = await collectExtraUsageTargets(geminiDir, options.extraDirs, async (root, extra) => {
    const dirs = extra ? [join(root, ".gemini", "tmp"), join(root, "tmp")] : [join(root, "tmp")];
    return (await Promise.all(dirs.map(dir => walkFiles(dir, "")))).flat().filter(sessionFile);
  });
  return scanLocalUsage(targetId, targets, options, async function* (file, filePath, size, { root }) {
    if (filePath.endsWith(".jsonl")) {
      let header: Record<string, unknown> | undefined, index = 0;
      for await (const msg of usageJsonLines(file, size)) {
        if (!header) { header = msg; continue; }
        const type = usageText(msg.type) ?? usageText(msg.role);
        if (!type || !["user", "gemini", "assistant", "model", "system", "info", "error", "warning", "debug"].includes(type)) continue;
        const row = messageUsage(msg, type, root, usageText(header.sessionId) ?? basename(filePath, ".jsonl"), index++,
          usageTime(header.lastUpdated) ?? usageTime(header.startTime));
        if (row) yield row;
      }
      return;
    }
    const doc = usageObject(JSON.parse(await file.readFile("utf8")));
    if (!Array.isArray(doc?.messages)) return;
    const sessionId = usageText(doc.sessionId) ?? basename(filePath, ".json");
    for (const [index, raw] of doc.messages.entries()) {
      const msg = usageObject(raw);
      if (!msg) continue;
      const row = messageUsage(msg, usageText(msg.type) ?? usageText(msg.role) ?? "", root, sessionId, index,
        usageTime(doc.lastUpdated) ?? usageTime(doc.startTime));
      if (row) yield row;
    }
  }, 3);
}
