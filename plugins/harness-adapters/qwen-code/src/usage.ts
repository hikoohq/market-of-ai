import { basename, join } from "node:path";
import type { HarnessReadUsageOptions } from "@hikoo-core/ai-law-contracts";
import { walkFiles } from "@hikoo-core/ai-tide-core";
import { collectExtraUsageTargets, scanLocalUsage, usageCount, usageId, usageJsonLines, usageText, usageTime } from "@hikoo-core/ai-tide-core/adapter";

export async function readUsage(targetId: string, configDir: string, options: HarnessReadUsageOptions = {}) {
  const targets = await collectExtraUsageTargets(configDir, options.extraDirs, async root =>
    (await walkFiles(join(root, "usage"), ".jsonl")).filter(path => /^token-usage-\d{4}-\d{2}\.jsonl$/.test(basename(path))));
  return scanLocalUsage(targetId, targets, options, async function* (file, _path, size, { root }) {
    for await (const row of usageJsonLines(file, size)) {
      const id = usageId(root, row.id), ts = usageTime(row.timestamp);
      const inputTokens = usageCount(row.inputTokens), outputTokens = usageCount(row.outputTokens);
      if (!id || !ts || (inputTokens === undefined && outputTokens === undefined)) continue;
      yield { id, ts, model: usageText(row.model), inputTokens, outputTokens, cacheReadTokens: usageCount(row.cachedTokens),
        reasoningTokens: usageCount(row.thoughtsTokens), source: usageText(row.source), executionId: usageText(row.executionId) };
    }
  });
}
