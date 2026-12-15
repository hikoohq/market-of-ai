import { basename, join } from "node:path";
import type { HarnessReadUsageOptions } from "@hikoo-core/ai-law-contracts";
import { walkFiles } from "@hikoo-core/ai-tide-core";
import { collectExtraUsageTargets, scanLocalUsage, usageCount, usageId, usageJsonLines, usageObject, usageText, usageTime } from "@hikoo-core/ai-tide-core/adapter";

export async function readUsage(targetId: string, agentDir: string, options: HarnessReadUsageOptions = {}) {
  const targets = await collectExtraUsageTargets(agentDir, options.extraDirs, async (root, extra) => {
    const dirs = extra ? [root, join(root, "hikoo-profile")] : [root];
    return (await Promise.all(dirs.map(dir => walkFiles(join(dir, "sessions"), ".jsonl")))).flat();
  });
  return scanLocalUsage(targetId, targets, options, async function* (file, filePath, size, { root }) {
    const sessionId = basename(filePath, ".jsonl");
    let lineNo = 0;
    for await (const row of usageJsonLines(file, size)) {
      lineNo++;
      const message = usageObject(row.message) ?? row;
      if (usageText(message.role) !== "assistant") continue;
      const usage = usageObject(message.usage) ?? usageObject(row.usage);
      if (!usage) continue;
      const inputTokens = usageCount(usage.input) ?? usageCount(usage.inputTokens);
      const outputTokens = usageCount(usage.output) ?? usageCount(usage.outputTokens);
      const cacheReadTokens = usageCount(usage.cacheRead);
      const cacheWriteTokens = usageCount(usage.cacheWrite);
      if (inputTokens === undefined && outputTokens === undefined && cacheReadTokens === undefined && cacheWriteTokens === undefined) {
        continue;
      }
      const ts = usageTime(message.timestamp) ?? usageTime(row.timestamp);
      if (!ts) continue;
      const model = usageText(message.model) ?? usageText(row.model);
      const id = usageId(root, sessionId, usageText(row.id) ?? String(lineNo), ts);
      if (!id) continue;
      yield {
        id,
        ts, nativeSessionId: sessionId,
        ...(model ? { model } : {}),
        ...(inputTokens !== undefined ? { inputTokens } : {}),
        ...(outputTokens !== undefined ? { outputTokens } : {}),
        ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
        ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
      };
    }
  });
}
