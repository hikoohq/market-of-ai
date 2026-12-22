import { basename, join, resolve } from "node:path";
import { homedir } from "node:os";
import type { HarnessReadUsageOptions, HarnessUsageRecord } from "@hikoo-core/ai-law-contracts";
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
    const records: { requestId: string; attempt: number; record: Omit<HarnessUsageRecord, "id"> }[] = [];
    const attempts = new Map<string, { max: number; counts: Map<number, number> }>();
    const seen = new Set<string>();
    for await (const row of usageJsonLines(file, size)) {
      if (row.type !== "model_io") continue;
      const response = usageObject(row.response);
      const usage = usageObject(response?.usage);
      const model = usageObject(row.model);
      const requestId = usageText(row.requestId)?.trim();
      const attempt = usageCount(typeof row.attempt === "string" ? Number(row.attempt) : row.attempt) ?? 1;
      const ts = usageTime(row.completedAt ?? row.startedAt);
      const inputTokens = usageCount(usage?.inputTokens);
      const outputTokens = usageCount(usage?.outputTokens);
      if (!requestId || !ts || (inputTokens === undefined && outputTokens === undefined)) continue;
      const modelId = usageText(model?.modelId);
      const providerId = usageText(model?.providerId);
      const record = {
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
      const receipt = JSON.stringify([requestId, attempt, record]);
      if (seen.has(receipt)) continue;
      seen.add(receipt);
      const group = attempts.get(requestId) ?? { max: attempt, counts: new Map<number, number>() };
      group.max = Math.max(group.max, attempt);
      group.counts.set(attempt, (group.counts.get(attempt) ?? 0) + 1);
      attempts.set(requestId, group);
      records.push({ requestId, attempt, record });
    }
    for (const [index, { requestId, attempt, record }] of records.entries()) {
      const group = attempts.get(requestId)!;
      const duplicate = group.counts.get(attempt)! > 1;
      const responseId = !duplicate && attempt === group.max ? requestId
        : `${requestId}#attempt-${attempt}${duplicate ? `-${index + 1}` : ""}`;
      const id = usageId(root, filePath, requestId, String(attempt), ...(duplicate ? [String(index + 1)] : []));
      if (id) yield { ...record, id, responseId };
    }
  }, 4);
}
