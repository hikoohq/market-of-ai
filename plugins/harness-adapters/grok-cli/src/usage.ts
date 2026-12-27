import { basename, dirname, join } from "node:path";
import type { HarnessReadUsageOptions } from "@hikoo-core/ai-law-contracts";
import { walkFiles } from "@hikoo-core/ai-tide-core";
import { collectExtraUsageTargets, scanLocalUsage, usageCount, usageId, usageObject, usageText, usageTime } from "@hikoo-core/ai-tide-core/adapter";

export async function readUsage(targetId: string, configDir: string, options: HarnessReadUsageOptions = {}) {
  const targets = await collectExtraUsageTargets(configDir, options.extraDirs, async (root, extra) => {
    const roots = extra ? [root, join(root, "hikoo-profile")] : [root];
    const lists = await Promise.all(roots.map(async dir => {
      const sessions = join(dir, "agent-host", "sessions");
      return (await walkFiles(sessions, "usage.json"))
        .filter(path => basename(path) === "usage.json" && (!extra || dirname(dirname(path)) === sessions));
    }));
    return lists.flat();
  });
  return scanLocalUsage(targetId, targets, options, async function* (file, path, size, { root }) {
    if (size > 16 * 1024 * 1024) throw new Error("Usage file exceeds read limit.");
    const raw = usageObject(JSON.parse(await file.readFile("utf8")));
    if (!raw || raw.sessionId !== basename(dirname(path)) || !Array.isArray(raw.turns)) return;
    let previousEnd: string | undefined;
    for (const turn of raw.turns) {
      const row = usageObject(turn);
      if (!row) continue;
      const id = usageId(root, raw.sessionId, row.turnId), ts = usageTime(row.endedAt);
      const inputTokens = usageCount(row.inputTokens), outputTokens = usageCount(row.outputTokens);
      const start = usageTime(row.startedAt) ?? previousEnd;
      previousEnd = ts;
      if (!id || !ts || (inputTokens === undefined && outputTokens === undefined)) continue;
      const startedAt = start && start < ts ? start : undefined;
      const primaryModel = usageText(row.primaryModelId);
      const model = primaryModel && primaryModel !== "hikoo_gateway" ? primaryModel : undefined;
      yield { id, ts, granularity: "turn", startedAt, nativeSessionId: usageText(raw.sessionId), ...(model && { model }), inputTokens, outputTokens, cacheReadTokens: usageCount(row.cachedReadTokens),
        cacheWriteTokens: usageCount(row.cacheCreationTokens), reasoningTokens: usageCount(row.reasoningTokens) };
    }
  }, 3);
}
