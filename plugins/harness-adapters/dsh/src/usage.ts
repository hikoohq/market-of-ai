import { basename, join } from "node:path";
import type { HarnessReadUsageOptions } from "@hikoo-core/ai-law-contracts";
import { walkFiles } from "@hikoo-core/ai-tide-core";
import { collectExtraUsageTargets, scanLocalUsage, usageCount, usageId, usageObject, usageText, usageTime } from "@hikoo-core/ai-tide-core/adapter";
import { decompressDshLines } from "./turn-log.js";

function parseJsonLine(line: string): Record<string, unknown> | undefined {
  try {
    return usageObject(JSON.parse(line));
  } catch {
    return undefined;
  }
}

export async function readUsage(targetId: string, configDir: string, options: HarnessReadUsageOptions = {}) {
  const targets = await collectExtraUsageTargets(configDir, options.extraDirs, async root =>
    (await walkFiles(join(root, "sessions"), "session.v4.jsonl.zstd")).filter(path => basename(path) === "session.v4.jsonl.zstd"));
  return scanLocalUsage(targetId, targets, options, async function* (file, _path, size, { root }) {
    if (size <= 0 || size > 32 * 1024 * 1024) return;
    let lines: string[];
    try {
      lines = decompressDshLines(await file.readFile());
    } catch {
      return;
    }
    if (!lines.length) return;
    const header = parseJsonLine(lines[0]);
    const sessionId = header?.type === "session" && header.version === 4 ? usageText(header.id) : undefined;
    if (!sessionId) return;
    const workspacePath = usageText(header?.cwd);
    for (let i = 1; i < lines.length; i++) {
      const row = parseJsonLine(lines[i]);
      if (row?.type !== "assistant/message") continue;
      const data = usageObject(row.data);
      const usage = usageObject(data?.usage);
      const message = usageObject(data?.message);
      const source = usageObject(message?.source);
      const responseId = usageText(message?.id)?.trim();
      const itemKey = responseId ?? (typeof row.seq === "number" ? String(row.seq) : undefined);
      const id = usageId(root, sessionId, itemKey);
      const ts = usageTime(row.time);
      const freshInputTokens = usageCount(usage?.inputTokens);
      const outputTokens = usageCount(usage?.outputTokens);
      if (!id || !ts || (freshInputTokens === undefined && outputTokens === undefined)) continue;
      yield {
        id,
        ts, nativeSessionId: sessionId,
        ...(responseId && { responseId }),
        ...(workspacePath && { workspacePath }),
        model: usageText(source?.model),
        freshInputTokens,
        outputTokens,
        cacheReadTokens: usageCount(usage?.cacheReadTokens),
        cacheWriteTokens: usageCount(usage?.cacheWriteTokens),
      };
    }
  }, 3);
}
