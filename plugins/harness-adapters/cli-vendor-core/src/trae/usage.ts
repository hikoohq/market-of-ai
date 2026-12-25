import { basename, join } from "node:path";
import type { HarnessReadUsageOptions } from "@hikoo-core/ai-law-contracts";
import { walkFiles } from "@hikoo-core/ai-tide-core";
import { collectExtraUsageTargets, scanLocalUsage, usageCount, usageId, usageJsonLines, usageObject, usageText, usageTime } from "@hikoo-core/ai-tide-core/adapter";

export async function readUsage(targetId: string, configDir: string, options: HarnessReadUsageOptions = {}) {
  const targets = await collectExtraUsageTargets(configDir, options.extraDirs, async (root, extra) => {
    const roots = extra ? [join(root, "cli"), root] : [root];
    const lists = await Promise.all(roots.flatMap(dir => ["sessions", "archived_sessions"]
      .map(subdir => walkFiles(join(dir, subdir), ".jsonl"))));
    return lists.flat().filter(path => basename(path).startsWith("rollout-"));
  });
  return scanLocalUsage(targetId, targets, options, async function* (file, _path, size, { root }) {
    let workspacePath: string | undefined;
    for await (const row of usageJsonLines(file, size)) {
      const payload = usageObject(row.payload);
      if (row.type === "session_meta" || row.type === "turn_context") {
        const cwd = usageText(payload?.cwd);
        if (cwd) workspacePath = cwd;
        continue;
      }
      if (row.type !== "token_usage_record") continue;
      const usage = usageObject(payload?.usage);
      const id = usageId(root, payload?.thread_id, payload?.response_id), ts = usageTime(row.timestamp);
      const inputTokens = usageCount(usage?.input_tokens), outputTokens = usageCount(usage?.output_tokens);
      if (!id || !ts || (inputTokens === undefined && outputTokens === undefined)) continue;
      yield {
        id, ts, nativeSessionId: usageText(payload?.thread_id), responseId: usageText(payload?.response_id),
        model: usageText(payload?.model_identity), ...(workspacePath && { workspacePath }),
        inputTokens, outputTokens,
        cacheReadTokens: usageCount(usage?.cached_input_tokens),
        cacheWriteTokens: usageCount(usage?.cache_creation_input_tokens ?? usage?.cache_write_input_tokens),
        reasoningTokens: usageCount(usage?.reasoning_output_tokens),
      };
    }
  });
}
