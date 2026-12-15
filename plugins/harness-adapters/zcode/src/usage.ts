import { basename, join, resolve } from "node:path";
import { homedir } from "node:os";
import type { HarnessReadUsageOptions } from "@hikoo-core/ai-law-contracts";
import { walkFiles } from "@hikoo-core/ai-tide-core";
import { collectExtraUsageTargets, scanLocalUsage, usageCount, usageId, usageJsonLines, usageObject, usageText, usageTime } from "@hikoo-core/ai-tide-core/adapter";
import { ZCODE_TARGET_ID } from "./shared.js";

export async function readZcodeUsage(options: HarnessReadUsageOptions = {}) {
  const storageDir = resolve(process.env.HIKOO_NATIVE_ZCODE_DIR || process.env.ZCODE_STORAGE_DIR || join(homedir(), ".zcode"));
  const targets = await collectExtraUsageTargets(storageDir, options.extraDirs, async (root, extra) => {
    const roots = extra ? [join(root, ".zcode"), root] : [root];
    return (await Promise.all(roots.map(dir => walkFiles(join(dir, "cli", "rollout"), ".jsonl"))))
      .flat().filter(path => basename(path).startsWith("model-io-"));
  });
  return scanLocalUsage(ZCODE_TARGET_ID, targets, options, async function* (file, filePath, size, { root }) {
    for await (const row of usageJsonLines(file, size)) {
      if (row.type !== "model_io") continue;
      const response = usageObject(row.response);
      const usage = usageObject(response?.usage);
      const model = usageObject(row.model);
      const id = usageId(root, filePath, row.requestId, String(row.attempt ?? 1));
      const ts = usageTime(row.completedAt ?? row.startedAt);
      const inputTokens = usageCount(usage?.inputTokens);
      const outputTokens = usageCount(usage?.outputTokens);
      if (!id || !ts || (inputTokens === undefined && outputTokens === undefined)) continue;
      const modelId = usageText(model?.modelId);
      const providerId = usageText(model?.providerId);
      yield {
        id,
        ts, nativeSessionId: usageText(row.sessionId),
        model: modelId,
        upstreamModel: providerId && modelId ? `${providerId}/${modelId}` : undefined,
        workspacePath: usageText(row.workspacePath ?? row.cwd),
        inputTokens,
        outputTokens,
        cacheReadTokens: usageCount(usage?.cacheReadTokens),
        cacheWriteTokens: usageCount(usage?.cacheWriteTokens),
        reasoningTokens: usageCount(usage?.reasoningTokens),
      };
    }
  });
}
